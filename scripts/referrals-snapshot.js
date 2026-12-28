#!/usr/bin/env node
// scripts/referrals-snapshot.js
// Server-side (GitHub Actions). Fetches referral data + holder list from Nodely/Algonode
// and writes referrals-snapshot.json. The browser reads this snapshot instead of hitting
// the indexer → zero rate-limit possible for visitors.

const fs = require('fs');

const CFG = JSON.parse(fs.readFileSync('falqbit-config.json', 'utf8'));
const NET = CFG.mainnet;
const R = CFG.referral;
const A = CFG.airdrop;  // for the airdrop-match-stacking stat
const MICRO = 1e6;

const IDX = 'https://mainnet-idx.4160.nodely.dev';
const IDX_FB = 'https://mainnet-idx.algonode.cloud';

const NOTE_R = R.payout_note_referrer_prefix || R.payout_note_prefix || 'falqbit-refpay-r:';
const NOTE_F = R.payout_note_referred_prefix || 'falqbit-refpay-f:';
const REWARD_R = R.reward_referrer || R.reward || 250000;
const REWARD_F = R.reward_referred || R.reward || 250000;

const EXTRA_EXCLUDED = [
  'YW5KDBPXOFQUDLAXBLSTMGB7TH77Y6HUNVVG4FLWYSKKCHLLYYCR5UHXZM',
  'SYRON5PUM6MQVP3IPMPGV2GHHLDNVC45KDMZEKJ7ACFHW4FH3ZLXH7SMP4'
];
// For referral logic: exclude ALL internal addresses (project can't refer itself, etc.)
const EXCLUDED = {};
[NET.project, NET.team, NET.rewards, NET.pool, NET.app_address, ...EXTRA_EXCLUDED].forEach(a => EXCLUDED[a] = 1);
// For the Network universe: show ABSOLUTELY ALL holders — matches the homepage's "119 holders" exactly.
const UNIVERSE_HIDDEN = {};
const PROJECT_WALLETS = {};
PROJECT_WALLETS[NET.project] = 'project';
PROJECT_WALLETS[NET.team] = 'team';
PROJECT_WALLETS[NET.app_address] = 'treasury';
PROJECT_WALLETS[NET.rewards] = 'rewards';
PROJECT_WALLETS[NET.pool] = 'pool';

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

async function pageAll(path, cap = 10000, dataKey = 'transactions') {
  let acc = [];
  let next = null;
  while (acc.length < cap) {
    const url = path + (next ? '&next=' + encodeURIComponent(next) : '');
    const j = await fetchJSON(url);
    const batch = j[dataKey] || [];
    acc = acc.concat(batch);
    if (!j['next-token'] || !batch.length) break;
    next = j['next-token'];
    await sleep(200);
  }
  return acc;
}

function decodeNote(n) {
  try { return Buffer.from(n, 'base64').toString('utf8'); } catch { return ''; }
}

function noteB64(s) {
  return encodeURIComponent(Buffer.from(s, 'utf8').toString('base64'));
}

async function accountState(addr) {
  const min = R.min_referred * MICRO;
  try {
    const [acctJson, txj] = await Promise.all([
      fetchJSON('/v2/accounts/' + addr).catch(() => null),
      pageAll('/v2/accounts/' + addr + '/transactions?tx-type=axfer&asset-id=' + NET.asset_id + '&limit=500', 1000)
    ]);
    const acct = acctJson && acctJson.account ? acctJson.account : null;
    const assets = (acct && acct.assets) || [];
    let holding = null;
    for (const a of assets) if (a['asset-id'] === NET.asset_id) { holding = a; break; }
    const cur = holding ? Number(holding.amount) : 0;

    // Walk history newest->oldest to find when balance last dipped below min
    const txs = (txj || []).slice().sort((a, b) => b['round-time'] - a['round-time']);
    const tNow = Math.floor(Date.now() / 1000);
    let bal = cur;
    let lastOk = bal >= min ? tNow : null;

    for (const t of txs) {
      const a = t['asset-transfer-transaction'];
      // A Tinyman swap reaches the buyer as an INNER transfer of an app call, so the
      // parent has no asset-transfer-transaction of its own. Skipping it here used to
      // hide every pool buy, which made the hold clock fall back to the opt-in time.
      let delta = 0;
      if (a && (a['asset-id'] === undefined || a['asset-id'] === NET.asset_id)) {
        if (a.receiver === addr) delta += a.amount;
        if (t.sender === addr) delta -= a.amount + (a['close-amount'] || 0);
      }
      (t['inner-txns'] || []).forEach(it => {
        const ia = it['asset-transfer-transaction'];
        if (!ia || ia['asset-id'] !== NET.asset_id) return;
        if (ia.receiver === addr) delta += ia.amount;
        if (it.sender === addr) delta -= ia.amount + (ia['close-amount'] || 0);
      });
      const before = bal - delta;
      if (bal >= min && before < min) { lastOk = t['round-time']; bal = before; break; }
      bal = before;
      if (bal < min && lastOk !== null) break;
    }

    const belowNow = cur < min;
    if (!belowNow && lastOk === tNow && txs.length > 0) {
      lastOk = txs[txs.length - 1]['round-time'];  // oldest known tx
    }

    if (!belowNow && lastOk === tNow) {
      try {
        const j = await fetchJSON('/v2/accounts/' + addr + '/transactions?limit=1&order=asc');
        const first = (j && j.transactions && j.transactions[0]) ? j.transactions[0]['round-time'] : null;
        return { bal: cur / MICRO, qualStart: first, below: false };
      } catch {
        return { bal: cur / MICRO, qualStart: null, below: false };
      }
    }
    return { bal: cur / MICRO, qualStart: belowNow ? null : lastOk, below: belowNow };
  } catch (e) {
    console.error('wallet state fail ' + addr + ': ' + e.message);
    return { bal: null, qualStart: null, below: false, unverified: true };
  }
}

async function fetchAllHolders() {
  console.log('→ fetching all FALQBIT holders (for network universe)…');
  const balances = await pageAll(
    '/v2/assets/' + NET.asset_id + '/balances?limit=1000&currency-greater-than=0',
    10000,
    'balances'
  );
  const holders = balances
    .filter(b => !b.deleted && b.amount > 0 && !UNIVERSE_HIDDEN[b.address])
    .map(b => ({
      address: b.address,
      amount: b.amount,
      type: PROJECT_WALLETS[b.address] || 'community'
    }));

  // Tinyman v2 pools don't appear in /balances but ARE real holders — fetch pool balance explicitly.
  try {
    const poolAcct = await fetchJSON('/v2/accounts/' + NET.pool + '?include-all=true');
    const assets = (poolAcct && poolAcct.account && poolAcct.account.assets) || [];
    const poolHolding = assets.find(a => a['asset-id'] === NET.asset_id);
    if (poolHolding && poolHolding.amount > 0 && !holders.some(h => h.address === NET.pool)) {
      holders.push({
        address: NET.pool,
        amount: poolHolding.amount,
        type: 'pool'
      });
      console.log('  + pool: ' + (poolHolding.amount / MICRO).toFixed(0) + ' FALQBIT');
    }
  } catch (e) {
    console.log('  could not fetch pool balance: ' + e.message);
  }

  return holders;
}

(async () => {
  console.log('Building referrals snapshot…');
  const startT = Math.floor(Date.parse(R.start) / 1000);
  const endT = Math.floor(Date.parse(R.end) / 1000);

  console.log('→ fetching referral pay transactions to app address…');
  const refTxns = await pageAll(
    '/v2/transactions?tx-type=pay&note-prefix=' + noteB64(R.note_prefix) + '&address=' + NET.app_address + '&address-role=receiver&limit=1000',
    5000
  );

  console.log('→ fetching rewards account payouts…');
  const paidTxns = await pageAll(
    '/v2/accounts/' + NET.rewards + '/transactions?tx-type=axfer&limit=1000',
    5000
  );

  // Parse referrals
  const REFS = [];
  const seenRef = {};
  refTxns.forEach(t => {
    const p = t['payment-transaction'];
    if (!p || p.receiver !== NET.app_address) return;
    const note = decodeNote(t.note || '');
    if (note.indexOf(R.note_prefix) !== 0) return;
    const ref = note.slice(R.note_prefix.length).trim();
    const referred = t.sender;
    const tt = t['round-time'];
    if (!/^[A-Z2-7]{58}$/.test(ref)) return;
    if (ref === referred) return;
    if (EXCLUDED[ref] || EXCLUDED[referred]) return;
    if (tt < startT || tt > endT) return;
    if (seenRef[referred]) return;
    seenRef[referred] = 1;
    REFS.push({ referred, referrer: ref, t: tt });
  });

  // Parse payouts (both sides)
  const PAID_REFERRER = {};
  const PAID_REFERRED = {};
  paidTxns.forEach(t => {
    const a = t['asset-transfer-transaction'];
    if (!a || a['asset-id'] !== NET.asset_id || t.sender !== NET.rewards) return;
    const note = decodeNote(t.note || '');
    if (note.indexOf(NOTE_R) === 0) {
      const referred = note.slice(NOTE_R.length).trim();
      PAID_REFERRER[referred] = { amount: a.amount / MICRO, t: t['round-time'], to: a.receiver };
    } else if (note.indexOf(NOTE_F) === 0) {
      const referredF = note.slice(NOTE_F.length).trim();
      PAID_REFERRED[referredF] = { amount: a.amount / MICRO, t: t['round-time'], to: a.receiver };
    }
  });

  console.log('→ ' + REFS.length + ' referrals found → checking wallet states…');
  const STATES = {};
  for (let i = 0; i < REFS.length; i++) {
    const r = REFS[i];
    // Skip if both sides already paid — state irrelevant for payout purposes but still useful for display
    STATES[r.referred] = await accountState(r.referred);
    await sleep(150);
    if ((i + 1) % 5 === 0) console.log(`  ${i + 1}/${REFS.length} checked`);
  }

  // Compute aggregates
  const spotsUsed = {};
  Object.keys(PAID_REFERRER).forEach(k => spotsUsed[k] = 1);
  Object.keys(PAID_REFERRED).forEach(k => spotsUsed[k] = 1);
  const paidN = Object.keys(spotsUsed).length;
  const spotsLeft = Math.max(0, R.spots - paidN);
  const paidAmt = Object.keys(PAID_REFERRER).length * REWARD_R + Object.keys(PAID_REFERRED).length * REWARD_F;

  let qualifyingNow = 0;
  REFS.forEach(r => {
    if (PAID_REFERRER[r.referred] || PAID_REFERRED[r.referred]) return;
    const st = STATES[r.referred];
    if (!st || st.below) return;
    qualifyingNow++;
  });

  // All holders (for network visualization background)
  const allHolders = await fetchAllHolders();

  // Hold rewards: when each 1M+ community wallet last reached 1M (unix time), used for the 90/180-day tiers.
  for (const h of allHolders) {
    if (h.type !== 'community' || h.amount < 1e6 * MICRO) continue;
    let st = STATES[h.address];
    if (!st) { st = await accountState(h.address); await sleep(150); }
    if (st.qualStart && !st.below) h.since = st.qualStart;
  }

  // Compute max referral depth (how many levels deep)
  const referrerOf = {};
  REFS.forEach(r => referrerOf[r.referred] = r.referrer);
  let maxDepth = 0;
  REFS.forEach(r => {
    let depth = 1;
    let cur = r.referrer;
    const seenDepth = { [r.referred]: 1 };
    while (referrerOf[cur] && !seenDepth[cur] && depth < 20) {
      seenDepth[cur] = 1;
      cur = referrerOf[cur];
      depth++;
    }
    if (depth > maxDepth) maxDepth = depth;
  });

  // Rewards flowing: paid + reserved (not-yet-paid qualifying)
  let reserved = 0;
  REFS.forEach(r => {
    if (PAID_REFERRER[r.referred] && PAID_REFERRED[r.referred]) return;
    const st = STATES[r.referred];
    if (st && !st.below) {
      if (!PAID_REFERRER[r.referred]) reserved += REWARD_R;
      if (!PAID_REFERRED[r.referred]) reserved += REWARD_F;
    }
  });
  let rewardsFlowing = paidAmt + reserved;

  // Add airdrop allocated to make "rewards flowing" show the complete ecosystem.
  // Reads the airdrop snapshot that was written by airdrop-snapshot.js earlier in this workflow run.
  try {
    const airdropSnap = JSON.parse(fs.readFileSync('airdrop-snapshot.json', 'utf8'));
    const airdropAllocated = ((airdropSnap.aggregate && airdropSnap.aggregate.budget_allocated_micro) || 0) / MICRO;
    rewardsFlowing += airdropAllocated;
    console.log('→ + airdrop allocated: ' + airdropAllocated.toFixed(0) + ' FALQBIT');
  } catch (e) {
    console.log('→ airdrop snapshot not readable (will skip): ' + e.message);
  }

  // In network = unique addresses across both sides
  const inNetwork = {};
  REFS.forEach(r => { inNetwork[r.referrer] = 1; inNetwork[r.referred] = 1; });
  const inNetworkCount = Object.keys(inNetwork).length;

  const snapshot = {
    updated_at: new Date().toISOString(),
    config: {
      start: R.start,
      end: R.end,
      spots: R.spots,
      reward_referrer: REWARD_R,
      reward_referred: REWARD_F,
      min_referrer: R.min_referrer,
      min_referred: R.min_referred,
      hold_days: R.hold_days,
      max_per_referrer: R.max_per_referrer,
      note_prefix: R.note_prefix
    },
    refs: REFS.map(r => ({
      referred: r.referred,
      referrer: r.referrer,
      t: r.t,
      state: STATES[r.referred] || null,
      paid_referrer: PAID_REFERRER[r.referred] || null,
      paid_referred: PAID_REFERRED[r.referred] || null
    })),
    paid_referrer: PAID_REFERRER,
    paid_referred: PAID_REFERRED,
    states: STATES,
    all_holders: allHolders,
    aggregate: {
      holders_total: allHolders.length,
      in_network_count: inNetworkCount,
      referrals_count: REFS.length,
      max_depth: maxDepth,
      rewards_flowing_micro: Math.round(rewardsFlowing),
      qualifying_now: qualifyingNow,
      paid_count: paidN,
      paid_amount: paidAmt,
      invited_total: REFS.length,
      spots_left: spotsLeft
    }
  };

  fs.writeFileSync('referrals-snapshot.json', JSON.stringify(snapshot));  // no indent — keeps file smaller
  console.log('✓ referrals-snapshot.json written');
  console.log(`  referrals:       ${REFS.length}`);
  console.log(`  qualifying now:  ${qualifyingNow}`);
  console.log(`  paid:            ${paidN}`);
  console.log(`  holders:         ${allHolders.length}`);
  console.log(`  max depth:       ${maxDepth}`);
  console.log(`  rewards flowing: ${(rewardsFlowing / 1).toFixed(0)} FALQBIT`);
})().catch(e => {
  console.error('FATAL:', e);
  process.exit(1);
});
