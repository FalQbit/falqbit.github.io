#!/usr/bin/env node
// scripts/airdrop-snapshot.js
// Runs server-side (GitHub Actions). Fetches live chain data from Nodely/Algonode
// and writes airdrop-snapshot.json. The browser page reads this JSON instead of
// hitting the indexer directly — zero rate-limit risk for visitors.

const fs = require('fs');
const path = require('path');

const CFG = JSON.parse(fs.readFileSync('falqbit-config.json', 'utf8'));
const NET = CFG.mainnet;
const A = CFG.airdrop;
const MICRO = 1e6;

const IDX = 'https://mainnet-idx.4160.nodely.dev';
const IDX_FB = 'https://mainnet-idx.algonode.cloud';

const EXCLUDED = {};
[NET.project, NET.team, NET.rewards, NET.pool, NET.app_address].forEach(a => EXCLUDED[a] = 1);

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

async function pageAll(path, cap = 10000) {
  let acc = [];
  let next = null;
  while (acc.length < cap) {
    const url = path + (next ? '&next=' + encodeURIComponent(next) : '');
    const j = await fetchJSON(url);
    const txs = j.transactions || [];
    acc = acc.concat(txs);
    if (!j['next-token'] || !txs.length) break;
    next = j['next-token'];
    await sleep(200);  // gentle pacing
  }
  return acc;
}

function decodeNote(n) {
  try { return Buffer.from(n, 'base64').toString('utf8'); } catch { return ''; }
}

function extractPoolBuys(txns) {
  const out = [];
  const seen = {};
  txns.forEach(t => {
    function check(tx, groupId) {
      const ax = tx['asset-transfer-transaction'];
      if (ax && ax['asset-id'] === NET.asset_id && tx.sender === NET.pool) {
        const rcv = ax.receiver;
        if (EXCLUDED[rcv]) return;
        const key = (tx.id || groupId) + ':' + rcv + ':' + ax.amount;
        if (seen[key]) return;
        seen[key] = 1;
        out.push({
          addr: rcv,
          amount: ax.amount,
          t: tx['round-time'] || t['round-time'] || 0,
          txid: tx.id || t.id || groupId
        });
      }
    }
    check(t, t.id);
    (t['inner-txns'] || []).forEach(it => check(it, t.id));
  });
  return out;
}

async function accountState(addr, boughtAt) {
  const min = A.min_buy * MICRO;
  try {
    const [acct, txj] = await Promise.all([
      fetchJSON('/v2/accounts/' + addr).catch(() => null),
      pageAll('/v2/accounts/' + addr + '/transactions?tx-type=axfer&asset-id=' + NET.asset_id + '&limit=500', 1000)
    ]);
    const assets = (acct && acct.account && acct.account.assets) || [];
    let holding = null;
    for (const a of assets) if (a['asset-id'] === NET.asset_id) { holding = a; break; }
    const cur = holding ? Number(holding.amount) : 0;

    const txs = (txj || []).slice().sort((a, b) => a['round-time'] - b['round-time']);
    let firstReceivedAt = null;
    for (const t of txs) {
      const ax = t['asset-transfer-transaction'];
      if (ax && ax.receiver === addr && ax.amount > 0) { firstReceivedAt = t['round-time']; break; }
      if (!ax) {
        let found = false;
        (t['inner-txns'] || []).forEach(it => {
          if (found) return;
          const ia = it['asset-transfer-transaction'];
          if (ia && ia['asset-id'] === NET.asset_id && ia.receiver === addr && ia.amount > 0) {
            firstReceivedAt = t['round-time']; found = true;
          }
        });
        if (found) break;
      }
    }

    return {
      balance: cur,
      below: cur < min,
      firstReceivedAt: firstReceivedAt,
      holdStart: boughtAt,
      unverified: false
    };
  } catch (e) {
    console.error('wallet state fail ' + addr + ': ' + e.message);
    return {
      balance: null,
      below: false,
      firstReceivedAt: boughtAt,
      holdStart: boughtAt,
      unverified: true
    };
  }
}

(async () => {
  console.log('Building airdrop snapshot…');
  const startT = Math.floor(Date.parse(A.start) / 1000);
  const afterTimeIso = new Date(startT * 1000).toISOString();

  console.log('→ fetching pool outbound (asset view)…');
  const r1 = await pageAll(
    '/v2/assets/' + NET.asset_id + '/transactions?address=' + NET.pool + '&address-role=sender&tx-type=axfer&after-time=' + encodeURIComponent(afterTimeIso) + '&limit=1000',
    5000
  );

  console.log('→ fetching pool outbound (account view)…');
  const r2 = await pageAll(
    '/v2/accounts/' + NET.pool + '/transactions?tx-type=axfer&asset-id=' + NET.asset_id + '&after-time=' + encodeURIComponent(afterTimeIso) + '&limit=1000',
    5000
  );

  console.log('→ fetching rewards account payouts…');
  const r3 = await pageAll('/v2/accounts/' + NET.rewards + '/transactions?tx-type=axfer&limit=1000', 5000);

  // Merge/dedupe pool txns
  const seenTx = {};
  const merged = [];
  [...r1, ...r2].forEach(t => {
    const k = t.id || JSON.stringify([t.sender, t['round-time'], (t['asset-transfer-transaction'] || {}).amount]);
    if (seenTx[k]) return;
    seenTx[k] = 1;
    merged.push(t);
  });

  let extracted = extractPoolBuys(merged).filter(x => x.t >= startT && (!A.end || x.t <= Date.parse(A.end) / 1000));
  const earliestByAddr = {};
  extracted.forEach(x => {
    if (!earliestByAddr[x.addr] || x.t < earliestByAddr[x.addr].t) earliestByAddr[x.addr] = x;
  });

  // Payouts
  const PAID = {};
  r3.forEach(t => {
    const ax = t['asset-transfer-transaction'];
    if (!ax || ax['asset-id'] !== NET.asset_id || t.sender !== NET.rewards) return;
    const note = decodeNote(t.note || '');
    if (note.indexOf(A.payout_note_prefix) !== 0) return;
    const addr = note.slice(A.payout_note_prefix.length).trim();
    if (!/^[A-Z2-7]{58}$/.test(addr)) return;
    PAID[addr] = { amount: ax.amount, t: t['round-time'], to: ax.receiver };
  });

  // Candidate list
  const candidates = Object.values(earliestByAddr);
  console.log('→ ' + candidates.length + ' candidate buyers → checking state…');

  // Serial wallet state checks (gentle on the indexer)
  const states = {};
  for (let i = 0; i < candidates.length; i++) {
    const b = candidates[i];
    states[b.addr] = await accountState(b.addr, b.t);
    await sleep(150);
    if ((i + 1) % 5 === 0) console.log(`  ${i + 1}/${candidates.length} checked`);
  }

  // Filter to confirmed first-time buyers with minimum buy amount
  const MIN_BUY_MICRO = A.min_buy * MICRO;
  const buys = candidates.filter(b => {
    const st = states[b.addr];
    if (!st) return false;
    if (st.firstReceivedAt === null) return false;
    if (st.firstReceivedAt < startT) return false;
    // NEW: must meet the minimum buy amount (1M FALQBIT default)
    if (b.amount < MIN_BUY_MICRO) {
      console.log(`  ⚠️  Skipping ${b.addr.slice(0,8)}... — bought only ${(b.amount / MICRO).toFixed(2)} FALQBIT (below ${A.min_buy} min)`);
      return false;
    }
    return true;
  }).map(b => {
    const st = states[b.addr];
    const paid = PAID[b.addr] || null;
    return {
      addr: b.addr,
      amount: b.amount,
      t: b.t,
      txid: b.txid,
      match_amount: Math.min(b.amount, A.cap_per_wallet * MICRO),
      balance: st.balance,
      below: st.below,
      first_received_at: st.firstReceivedAt,
      hold_ends_at: b.t + (A.hold_days * 86400),
      paid: !!paid,
      paid_amount: paid ? paid.amount : 0,
      paid_at: paid ? paid.t : null,
      unverified: st.unverified || false
    };
  });

  // oldest buy first: the first wallets in are the first to qualify, so they lead the list
  buys.sort((x, y) => x.t - y.t);

  const match_paid_count = buys.filter(b => b.paid).length;
  const match_paid_total = buys.reduce((s, b) => s + (b.paid ? b.paid_amount : 0), 0);
  const qualifying_now_count = buys.filter(b => !b.below && !b.paid).length;
  const budget_allocated = buys.reduce((s, b) => s + b.match_amount, 0);

  const snapshot = {
    updated_at: new Date().toISOString(),
    config: {
      budget: A.budget,
      cap_per_wallet: A.cap_per_wallet,
      hold_days: A.hold_days,
      min_buy: A.min_buy,
      start: A.start
    },
    buys: buys,
    aggregate: {
      first_time_buyers_count: buys.length,
      qualifying_now_count: qualifying_now_count,
      match_paid_count: match_paid_count,
      match_paid_total_micro: match_paid_total,
      budget_allocated_micro: budget_allocated,
      budget_total_micro: A.budget * MICRO
    }
  };

  fs.writeFileSync('airdrop-snapshot.json', JSON.stringify(snapshot, null, 2));
  console.log('✓ airdrop-snapshot.json written');
  console.log(`  first-time buyers: ${buys.length}`);
  console.log(`  qualifying now:    ${qualifying_now_count}`);
  console.log(`  paid:              ${match_paid_count}`);
  console.log(`  allocated:         ${(budget_allocated / MICRO).toFixed(2)}M FALQBIT`);
})().catch(e => {
  console.error('FATAL:', e);
  process.exit(1);
});
