// A peg-out releases reserve BTC only once the Sequentia block holding the
// returned SBTC is explicitly final (`posfinal === true && !unresolvedconflict`,
// `anchorstatus === 'standing'`, `chain_operational === true`, and `anchordepth >= minDepth`)
// AND its Bitcoin anchor is on Bitcoin's active chain (`getblockhash(height) === anchorhash`)
// with at least `max(btc.min_conf, btc.release_min_anchor_depth)` confirmations (default floor 6).
// `poscertified === true` alone never releases irreversible Bitcoin.
//
// Run: node --test test/pegout-anchor.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { scanPegouts, doneEntry, doneKey, isCompleted, __configureForTest } from '../bridge.mjs';

const SBTC = 'SBTC_ASSET_ID';
const SEQ_CFG = { sbtc_asset: SBTC, fee_asset: 'FEE_ASSET_ID' };
const BTC_CFG = { change_addr: 'reserveChange', fee_sat_vb: 2 };
const KEY = doneKey('seq', 'retTx', 0);

function makeChain() {
  const c = {
    btcTip: 1005,                   // anchor A1000 has 6 confirmations at tip 1005
    btcStale: new Set(),            // anchor hashes no longer on Bitcoin's best chain
    anchorStatus: 'ok',
    validateAnchor: true,
    confirmedReleases: new Set(),
    headers: {
      S1: {
        hash: 'S1', height: 50, confirmations: 3,
        anchorheight: 1000, anchorhash: 'A1000',
        poscertified: true, posfinal: true, unresolvedconflict: false,
        anchorstatus: 'standing', chain_operational: true, anchordepth: 6,
        nextblockhash: 'S2',
      },
      S2: {
        hash: 'S2', height: 51, confirmations: 2,
        anchorheight: 1000, anchorhash: 'A1000',
        poscertified: true, posfinal: true, unresolvedconflict: false,
        anchorstatus: 'standing', chain_operational: true, anchordepth: 6,
        nextblockhash: 'S3',
      },
      S3: {
        hash: 'S3', height: 52, confirmations: 1,
        anchorheight: 1000, anchorhash: 'A1000',
        poscertified: true, posfinal: true, unresolvedconflict: false,
        anchorstatus: 'standing', chain_operational: true, anchordepth: 6,
      },
    },
    released: [],
  };
  c.seqrpc = async (method, params) => {
    if (method === 'listunspent') {
      return [{ txid: 'retTx', vout: 0, address: 'retAddr', amount: 0.3, asset: SBTC, confirmations: 3 }];
    }
    if (method === 'listlockunspent') return [];
    if (method === 'lockunspent') return true;
    if (method === 'gettransaction') return { txid: params[0], blockhash: 'S1', confirmations: 3 };
    if (method === 'getblockheader') {
      const h = c.headers[params[0]];
      if (!h) throw new Error('Block not found');
      return h;
    }
    if (method === 'getanchorstatus') {
      const tip = Object.values(c.headers).find((h) => !h.nextblockhash && h.confirmations === 1) || c.headers.S3;
      return {
        validateanchor: c.validateAnchor,
        anchorstatus: c.anchorStatus,
        anchorheight: tip.anchorheight,
        anchorhash: tip.anchorhash,
      };
    }
    throw new Error('unexpected seq rpc ' + method);
  };
  c.btcrpc = async (method, params) => {
    if (method === 'getblockcount') return c.btcTip;
    if (method === 'getblockheader') {
      const hash = params[0];
      const height = Number(hash.slice(1));
      return { hash, height, confirmations: c.btcStale.has(hash) ? -1 : c.btcTip - height + 1 };
    }
    if (method === 'getblockhash') {
      const h = Number(params[0]);
      const expected = 'A' + h;
      return c.btcStale.has(expected) ? 'ORPHAN_REPLACEMENT_' + h : expected;
    }
    if (method === 'walletcreatefundedpsbt') return { psbt: 'psbt0' };
    if (method === 'walletprocesspsbt') return { psbt: 'psbt1' };
    if (method === 'finalizepsbt') return { complete: true, hex: 'DEADBEEF' };
    if (method === 'decoderawtransaction') return { txid: 'relTx', vin: [{ txid: 'reserveUTXO', vout: 0 }] };
    if (method === 'sendrawtransaction') { c.released.push(params[0]); return 'relTx'; }
    if (method === 'gettransaction') {
      if (params[0] === 'relTx' && c.released.length) {
        return { txid: 'relTx', confirmations: c.confirmedReleases.has('relTx') ? 1 : 0 };
      }
      throw new Error('Invalid or non-wallet transaction id');
    }
    throw new Error('unexpected btc rpc ' + method);
  };
  return c;
}

function setup(c, opts = {}) {
  const state = { pegins: {}, pegouts: { retAddr: { btc_dest: 'btcDest', created: 0 } }, done: {}, next_index: 0 };
  __configureForTest({
    state, seqrpc: c.seqrpc, btcrpc: c.btcrpc, seq: SEQ_CFG, btc: BTC_CFG,
    seqMinConf: 1, requireAnchor: true, ...opts,
  });
}

test('default btc.min_conf is 6: shallow anchors hold the release until buried 6 deep', async () => {
  const c = makeChain();
  setup(c); // uses default BTC_MIN_CONF = 6

  // At tip 1004, A1000 has 5 confirmations (< 6): must NOT release.
  c.btcTip = 1004;
  c.headers.S1.anchordepth = 5;
  await scanPegouts();
  assert.equal(c.released.length, 0, 'no release at 5 of 6 confirmations');
  assert.equal(doneEntry(KEY), undefined);

  // Bitcoin block 1005 arrives: A1000 has 6 confirmations -> broadcasts into broadcast state.
  c.btcTip = 1005;
  c.headers.S1.anchordepth = 6;
  await scanPegouts();
  assert.equal(c.released.length, 1, 'released once anchor reaches 6 confirmations');
  assert.equal(doneEntry(KEY).stage, 'broadcast', 'tracked in broadcast stage until confirmed');
  assert.equal(isCompleted(KEY), false);

  // Never released twice while in broadcast stage, and completes once confirmed on Bitcoin.
  await scanPegouts();
  assert.equal(c.released.length, 1);
  c.confirmedReleases.add('relTx');
  await scanPegouts();
  assert.equal(isCompleted(KEY), true);
});

test('poscertified === true alone NEVER releases BTC at depth 1 or deeper without explicit finality', async () => {
  const c = makeChain();
  setup(c, { btcMinConf: 1 });
  c.btcTip = 1000;
  // Strip explicit finality fields, leaving only legacy poscertified: true at depth 1.
  for (const h of Object.values(c.headers)) {
    delete h.posfinal;
    delete h.anchorstatus;
    delete h.anchordepth;
    h.poscertified = true;
  }
  await scanPegouts();
  assert.equal(c.released.length, 0, 'poscertified at depth 1 must never release irreversible BTC');

  // Even with 10 Bitcoin confirmations, poscertified alone without posfinal or standing anchorstatus is refused.
  c.btcTip = 1010;
  await scanPegouts();
  assert.equal(c.released.length, 0, 'poscertified without posfinal or standing anchorstatus is refused');
});

test('returnIsFinal requires ALL FIVE explicit Sequentia finality fields together (posfinal: false never passes even with standing anchor >= 6)', async () => {
  const c = makeChain();
  setup(c, { btcMinConf: 2 });
  c.btcTip = 1015;
  c.headers.S1.posfinal = false;
  c.headers.S1.poscertified = true;
  c.headers.S1.anchorstatus = 'standing';
  c.headers.S1.unresolvedconflict = false;
  c.headers.S1.chain_operational = true;
  c.headers.S1.anchordepth = 16;

  await scanPegouts();
  assert.equal(c.released.length, 0, 'posfinal === false must never release even at deep standing anchordepth');

  // Missing ANY ONE of the five required finality fields fails closed.
  for (const field of ['posfinal', 'anchordepth', 'anchorstatus', 'chain_operational', 'unresolvedconflict']) {
    const cMissing = makeChain();
    delete cMissing.headers.S1[field];
    setup(cMissing);
    await scanPegouts();
    assert.equal(cMissing.released.length, 0, `missing ${field} must fail closed`);
  }
});

test('unresolvedconflict, non-standing anchorstatus, or non-operational chain holds the release even if posfinal is true', async () => {
  for (const bad of [
    { unresolvedconflict: true },
    { unresolvedconflict: null },
    { anchorstatus: 'undecided' },
    { anchorstatus: 'replaced' },
    { chain_operational: false },
  ]) {
    const c = makeChain();
    Object.assign(c.headers.S1, bad);
    setup(c);
    await scanPegouts();
    assert.equal(c.released.length, 0, 'must block release when header has ' + JSON.stringify(bad));
  }
});

test('an anchor that Bitcoin reorged away holds the release', async () => {
  const c = makeChain();
  setup(c);
  c.btcTip = 1010;
  c.btcStale.add('A1000');
  await scanPegouts();
  assert.equal(c.released.length, 0, 'anchor block off Bitcoin active chain: no release');
  c.btcStale.delete('A1000');
  await scanPegouts();
  assert.equal(c.released.length, 1);
});

test('an unhealthy or unvalidated node anchor holds the release', async () => {
  const c = makeChain();
  setup(c);
  c.btcTip = 1010;
  c.anchorStatus = 'no_connection';
  await scanPegouts();
  assert.equal(c.released.length, 0);

  c.anchorStatus = 'ok';
  c.validateAnchor = false;
  await scanPegouts();
  assert.equal(c.released.length, 0, 'unvalidated anchor node cannot authorize release');

  c.validateAnchor = true;
  await scanPegouts();
  assert.equal(c.released.length, 1);
});

test('a block header without finality fields holds the release', async () => {
  const c = makeChain();
  setup(c);
  c.btcTip = 1010;
  for (const h of Object.values(c.headers)) {
    delete h.posfinal;
    delete h.poscertified;
    delete h.anchorstatus;
  }
  await scanPegouts();
  assert.equal(c.released.length, 0);
});

test('a return in a block off the active chain does not release', async () => {
  const c = makeChain();
  setup(c);
  c.btcTip = 1010;
  c.headers.S1.confirmations = -1;
  await scanPegouts();
  assert.equal(c.released.length, 0);
});

test('btc.release_min_anchor_depth enforces dedicated burial depth above btc.min_conf before releasing reserve BTC', async () => {
  const c = makeChain();
  setup(c, { btc: { ...BTC_CFG, min_conf: 6, release_min_anchor_depth: 12 } });

  // Anchor at height 1000 with 6 confirmations (enough for btc.min_conf = 6, below release_min_anchor_depth = 12): MUST hold.
  c.btcTip = 1005;
  c.headers.S1.anchordepth = 6;
  await scanPegouts();
  assert.equal(c.released.length, 0, 'depth 6 (< release_min_anchor_depth 12) must not release');

  // Anchor at depth 11 (still insufficient): MUST hold.
  c.btcTip = 1010;
  c.headers.S1.anchordepth = 11;
  await scanPegouts();
  assert.equal(c.released.length, 0, 'depth 11 (< release_min_anchor_depth 12) must not release');

  // Bitcoin has 12 confirmations, but Sequentia header anchordepth is still 11: MUST hold.
  c.btcTip = 1011;
  c.headers.S1.anchordepth = 11;
  await scanPegouts();
  assert.equal(c.released.length, 0, 'Sequentia anchordepth 11 (< 12) must not release');

  // Sequentia header anchordepth is 12, but Bitcoin anchor only has 11 confirmations: MUST hold.
  c.btcTip = 1010;
  c.headers.S1.anchordepth = 12;
  await scanPegouts();
  assert.equal(c.released.length, 0, 'Bitcoin anchor confirmations 11 (< 12) must not release');

  // Both Sequentia anchordepth and Bitcoin anchor confirmations reach 12: release proceeds.
  c.btcTip = 1011;
  c.headers.S1.anchordepth = 12;
  await scanPegouts();
  assert.equal(c.released.length, 1, 'released once anchor reaches release_min_anchor_depth 12');
  assert.equal(doneEntry(KEY).stage, 'broadcast');
});
