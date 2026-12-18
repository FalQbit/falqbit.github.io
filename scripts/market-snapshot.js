#!/usr/bin/env node
// scripts/market-snapshot.js
// Server-side (GitHub Actions). Fetches pool transactions since launch, builds the swap list
// (for price chart) and daily activity buckets. Writes market-snapshot.json.

const fs = require('fs');

const CFG = JSON.parse(fs.readFileSync('falqbit-config.json', 'utf8'));
const NET = CFG.mainnet;
const MICRO = 1e6;

const IDX = 'https://mainnet-idx.4160.nodely.dev';
const IDX_FB = 'https://mainnet-idx.algonode.cloud';

const LAUNCH_ISO = '2026-11-02T00:00:00Z';

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function fetchJSON(pathUrl, attempt = 0) {
  const url = IDX + pathUrl;
  const fb = IDX_FB + pathUrl;
  try {
    const r = await fetch(url, { headers: { 'accept': 'application/json' } });
    if (!r.ok) throw new Error('nodely ' + r.status);
    return r.json();
  } catch (e1) {
    try {
      const r = await fetch(fb, { headers: { 'accept': 'application/json' } });
      if (!r.ok) throw new Error('algonode ' + r.status);
      return r.json();
    } catch (e2) {
      if (attempt < 3) {
        await sleep(2000 * (attempt + 1));
        return fetchJSON(pathUrl, attempt + 1);
      }
      throw new Error('both indexers failed: ' + e1.message + ' | ' + e2.message);
    }
  }
}

async function pageAll(path, cap = 30000) {
  let acc = [];
  let next = null;
  while (acc.length < cap) {
    const url = path + (next ? '&next=' + encodeURIComponent(next) : '');
    const j = await fetchJSON(url);
    const txs = j.transactions || [];
    acc = acc.concat(txs);
    if (!j['next-token'] || !txs.length) break;
    next = j['next-token'];
    await sleep(150);
  }
  return acc;
}

function dayKey(t) { return new Date(t * 1000).toISOString().slice(0, 10); }

(async () => {
  console.log('Building market snapshot…');
  const startT = Math.floor(Date.parse(LAUNCH_ISO) / 1000);

  // Fetch ALL pool transactions since launch (for swaps + activity)
  console.log('→ fetching pool transactions since launch…');
  const poolTxs = await pageAll(
    '/v2/accounts/' + NET.pool + '/transactions?limit=1000&after-time=' + encodeURIComponent(LAUNCH_ISO),
    30000
  );
  console.log('  ' + poolTxs.length + ' pool transactions');

  // Also fetch all asset transactions for activity (includes axfer transfers)
  console.log('→ fetching all asset transactions since launch…');
  const assetTxs = await pageAll(
    '/v2/assets/' + NET.asset_id + '/transactions?limit=1000&after-time=' + encodeURIComponent(LAUNCH_ISO),
    30000
  );
  console.log('  ' + assetTxs.length + ' asset transactions');

  // Fetch gate application transactions — these are the unlock calls.
  // The actual afrz (asset freeze/unfreeze) happens as an INNER transaction of the application call,
  // and the OUTER appl tx doesn't involve the asset directly, so /v2/assets/.../transactions misses them.
  console.log('→ fetching gate app transactions (for unlock events)…');
  const gateTxs = await pageAll(
    '/v2/transactions?application-id=' + NET.app_id + '&limit=1000&after-time=' + encodeURIComponent(LAUNCH_ISO),
    30000
  );
  console.log('  ' + gateTxs.length + ' gate app transactions');

  // Build swap list from pool transactions (grouped by atomic group)
  console.log('→ parsing swaps…');
  const byGroup = {};
  const seenTx = {};
  poolTxs.forEach(t => {
    if (seenTx[t.id]) return;
    seenTx[t.id] = 1;
    const g = t.group || t.id;
    if (!byGroup[g]) byGroup[g] = { t: t['round-time'], algoIn: 0, algoOut: 0, fqIn: 0, fqOut: 0, sender: '', receiver: '' };
    const bg = byGroup[g];
    function walk(x) {
      const p = x['payment-transaction'];
      const a = x['asset-transfer-transaction'];
      if (p && (p.amount || 0) > 0) {
        if (p.receiver === NET.pool) { bg.algoIn += p.amount; bg.sender = x.sender; }
        else if (x.sender === NET.pool) { bg.algoOut += p.amount; bg.receiver = p.receiver; }
      }
      if (a && a['asset-id'] === NET.asset_id && (a.amount || 0) > 0) {
        if (a.receiver === NET.pool) { bg.fqIn += a.amount; bg.sender = x.sender; }
        else if (x.sender === NET.pool) { bg.fqOut += a.amount; bg.receiver = a.receiver; }
      }
      (x['inner-txns'] || []).forEach(walk);
    }
    walk(t);
  });

  const swaps = [];
  const trades = [];
  for (const g in byGroup) {
    const b = byGroup[g];
    // Simple swap detection (for price chart)
    if (b.algoIn > 0 && b.fqOut > 0 && b.algoOut === 0) {
      swaps.push({ t: b.t, price: (b.algoIn / b.fqOut) * MICRO, vol: b.fqOut / MICRO, side: 'buy' });
    } else if (b.fqIn > 0 && b.algoOut > 0 && b.fqOut === 0) {
      swaps.push({ t: b.t, price: (b.algoOut / b.fqIn) * MICRO, vol: b.fqIn / MICRO, side: 'sell' });
    }
    // Net direction (for trade feed)
    const netAlgo = b.algoIn - b.algoOut;
    const netFq = b.fqIn - b.fqOut;
    if (netAlgo > 1000 && netFq < -1000) {
      trades.push({ t: b.t, side: 'buy', algo: netAlgo / MICRO, fq: (-netFq) / MICRO, addr: b.sender || b.receiver });
    } else if (netFq > 1000 && netAlgo < -1000) {
      trades.push({ t: b.t, side: 'sell', algo: (-netAlgo) / MICRO, fq: netFq / MICRO, addr: b.sender || b.receiver });
    }
  }
  swaps.sort((a, b) => a.t - b.t);
  trades.sort((a, b) => b.t - a.t);
  console.log('  ' + swaps.length + ' swaps · ' + trades.length + ' trades');

  // Build daily activity buckets
  console.log('→ building daily activity…');
  const days = {};
  const unlockedAccs = {};
  function ensureDay(k, t) {
    if (!days[k]) days[k] = { key: k, t: t, buys: 0, sells: 0, unlocks: 0, transfers: 0, vol: 0, unlocked_accs: {} };
    return days[k];
  }
  const seen2 = {};
  // Walk asset txs (axfer: buys, sells, transfers)
  assetTxs.forEach(t => {
    if (seen2[t.id]) return;
    seen2[t.id] = 1;
    function walk(tx, time) {
      const k = dayKey(time);
      const d = ensureDay(k, time);
      const a = tx['asset-transfer-transaction'];
      const f = tx['asset-freeze-transaction'];
      if (tx['tx-type'] === 'axfer' && a && a['asset-id'] === NET.asset_id && a.amount > 0) {
        if (tx.sender === NET.pool) { d.buys++; d.vol += a.amount / MICRO; }
        else if (a.receiver === NET.pool) { d.sells++; d.vol += a.amount / MICRO; }
        else { d.transfers++; }
      } else if (tx['tx-type'] === 'afrz' && f && f['asset-id'] === NET.asset_id && f['new-freeze-status'] === false) {
        // Direct afrz unlock (rare — usually happens inside app calls)
        d.unlocks++;
        const acc = f['address'] || f['freeze-account'];
        if (acc) { unlockedAccs[acc] = 1; d.unlocked_accs[acc] = 1; }
      }
      (tx['inner-txns'] || []).forEach(it => walk(it, time));
    }
    walk(t, t['round-time']);
  });

  // Walk gate app txs — each application call to the gate includes inner afrz as the unlock mechanism.
  // Use outer tx's round-time so day grouping is consistent.
  gateTxs.forEach(t => {
    if (seen2[t.id]) return;
    seen2[t.id] = 1;
    const time = t['round-time'];
    const k = dayKey(time);
    const d = ensureDay(k, time);
    let foundUnlock = false;
    function scan(tx) {
      const f = tx['asset-freeze-transaction'];
      if (tx['tx-type'] === 'afrz' && f && f['asset-id'] === NET.asset_id && f['new-freeze-status'] === false) {
        foundUnlock = true;
        const acc = f['address'] || f['freeze-account'];
        if (acc) { unlockedAccs[acc] = 1; d.unlocked_accs[acc] = 1; }
      }
      (tx['inner-txns'] || []).forEach(scan);
    }
    scan(t);
    if (foundUnlock) d.unlocks++;
  });
  // Convert days into array with counts (don't need full unlock_accs set for output, just counts)
  const dailyArr = Object.values(days).map(d => ({
    key: d.key,
    t: d.t,
    buys: d.buys,
    sells: d.sells,
    unlocks: d.unlocks,
    transfers: d.transfers,
    vol: d.vol,
    unlocked_count: Object.keys(d.unlocked_accs).length
  }));
  dailyArr.sort((a, b) => a.key.localeCompare(b.key));
  console.log('  ' + dailyArr.length + ' day buckets');

  // Cumulative totals
  const cumulative = {
    total_tx: dailyArr.reduce((s, d) => s + d.buys + d.sells + d.unlocks + d.transfers, 0),
    buys: dailyArr.reduce((s, d) => s + d.buys, 0),
    sells: dailyArr.reduce((s, d) => s + d.sells, 0),
    vol: dailyArr.reduce((s, d) => s + d.vol, 0),
    unique_unlocked: Object.keys(unlockedAccs).length
  };

  const snapshot = {
    updated_at: new Date().toISOString(),
    launch: LAUNCH_ISO,
    swaps: swaps,          // for price chart
    trades: trades.slice(0, 500), // most recent 500 trades (for trade feed)
    daily: dailyArr,       // for activity chart
    cumulative: cumulative
  };

  fs.writeFileSync('market-snapshot.json', JSON.stringify(snapshot));
  console.log('✓ market-snapshot.json written');
  console.log(`  swaps:         ${swaps.length}`);
  console.log(`  trades:        ${trades.length}`);
  console.log(`  days:          ${dailyArr.length}`);
  console.log(`  total txs:     ${cumulative.total_tx}`);
  console.log(`  unique unlocked: ${cumulative.unique_unlocked}`);
})().catch(e => {
  console.error('FATAL:', e);
  process.exit(1);
});
