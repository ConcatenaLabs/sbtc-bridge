// GET /status reports the SBTC owed to peg-outs still awaiting their BTC release.
//
// `earmarked_pegout_sbtc` must equal exactly what scanPegins locks and keeps out of the recyclable
// float: every peg-out return still held as a wallet UTXO whose release has not confirmed, at any
// confirmation depth, locked or not, in any in-flight state. Completed releases are free float and
// are excluded. `unreleased_pegout_sbtc` adds any unreleased peg-out whose return is no longer a
// wallet UTXO, so the liability is never under-reported. RPC failures report null, never 0.
//
// Run: node --test test/status-earmark.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { handleHttpRequest, earmarkedPegoutUtxos, doneKey, __configureForTest } from '../bridge.mjs';

const SBTC = 'SBTC_ASSET_ID';
const FEE = 'FEE_ASSET_ID';
const SATS = (btc) => Math.round(Number(btc) * 1e8);

// Sequentia wallet at the UTXO level: listunspent omits locked outputs (as sequentiad does) and,
// unless include_unsafe is set, unconfirmed incoming ones; listlockunspent + gettransaction reveal
// the locked ones. `history` holds wallet transactions whose outputs were already spent.
function makeSeq({ utxos = [], history = [], balance, fail = {} } = {}) {
  const coins = utxos.map((u) => ({ asset: SBTC, locked: false, confirmations: 1, ...u }));
  const all = [...coins, ...history.map((u) => ({ asset: SBTC, confirmations: 1, ...u }))];
  return async (method, params) => {
    if (fail[method]) throw new Error(fail[method]);
    if (method === 'getbalance') return balance ?? coins.reduce((a, u) => a + SATS(u.amount), 0) / 1e8;
    if (method === 'listunspent') {
      const [minConf, , addrs, includeUnsafe, opts] = params;
      return coins
        .filter((u) => !u.locked && u.confirmations >= minConf && (includeUnsafe || u.confirmations > 0))
        .filter((u) => (!addrs || !addrs.length || addrs.includes(u.address)) && (!opts?.asset || u.asset === opts.asset))
        .map(({ txid, vout, address, amount, asset, confirmations }) => ({ txid, vout, address, amount, asset, confirmations }));
    }
    if (method === 'listlockunspent') return coins.filter((u) => u.locked).map(({ txid, vout }) => ({ txid, vout }));
    if (method === 'gettransaction') {
      const outs = all.filter((u) => u.txid === params[0]);
      if (!outs.length) throw new Error('Invalid or non-wallet transaction id');
      return {
        txid: params[0], confirmations: outs[0].confirmations,
        details: outs.map((u) => ({ address: u.address, category: 'receive', amount: u.amount, vout: u.vout, asset: u.asset })),
      };
    }
    throw new Error('unexpected seq rpc ' + method);
  };
}

const btcrpc = async (m) => (m === 'getbalances' ? { mine: { trusted: 5 } } : []);

function configure({ pegouts = {}, done = {}, seqrpc }) {
  __configureForTest({
    state: { pegins: {}, pegouts, done, next_index: 0 },
    seqrpc, btcrpc,
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: {},
  });
}

function getStatus() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handleHttpRequest);
    srv.listen(0, '127.0.0.1', async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${srv.address().port}/status`);
        resolve({ code: res.status, body: await res.json() });
      } catch (e) { reject(e); } finally { srv.close(); }
    });
  });
}

test('zero peg-outs: earmarked_pegout_sbtc is exactly 0 and the whole balance is free', async () => {
  configure({ seqrpc: makeSeq({ utxos: [{ txid: 'float', vout: 0, address: 'bridgeFloat', amount: 1.25 }] }) });
  const { code, body } = await getStatus();
  assert.equal(code, 200);
  assert.equal(body.bridge_sbtc_balance, 1.25);
  assert.equal(body.earmarked_pegout_sbtc, 0);
  assert.equal(body.unreleased_pegout_sbtc, 0);
  assert.equal(body.free_sbtc_balance, 1.25);
  assert.equal(body.pegout_returns_awaiting_release, 0);
  assert.equal(body.earmark_error, null);
  // existing fields are unchanged
  assert.equal(body.reserve_btc, 5);
  assert.equal(body.pegouts, 0);
  assert.equal(body.sbtc_asset, SBTC);
});

test('peg-out addresses with no return yet earmark nothing', async () => {
  configure({
    pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
    seqrpc: makeSeq({ utxos: [{ txid: 'float', vout: 0, address: 'bridgeFloat', amount: 0.5 }] }),
  });
  const { body } = await getStatus();
  assert.equal(body.earmarked_pegout_sbtc, 0);
  assert.equal(body.free_sbtc_balance, 0.5);
});

test('a single pending peg-out return is earmarked at its exact amount', async () => {
  const key = doneKey('seq', 'ret1', 0);
  configure({
    pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
    done: { [key]: { stage: 'pending', txid: 'relTx', at: 1 } },
    seqrpc: makeSeq({ utxos: [
      { txid: 'ret1', vout: 0, address: 'retA', amount: 0.3 },
      { txid: 'float', vout: 0, address: 'bridgeFloat', amount: 0.2 },
    ] }),
  });
  const { body } = await getStatus();
  assert.equal(body.bridge_sbtc_balance, 0.5);
  assert.equal(body.earmarked_pegout_sbtc, 0.3);
  assert.equal(body.unreleased_pegout_sbtc, 0.3);
  assert.equal(body.free_sbtc_balance, 0.2);
  assert.equal(body.pegout_returns_awaiting_release, 1);
});

test('a single completed peg-out is not earmarked; its return is free float', async () => {
  configure({
    pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
    done: { [doneKey('seq', 'ret1', 0)]: { stage: 'done', txid: 'relTx', at: 1 } },
    seqrpc: makeSeq({ utxos: [{ txid: 'ret1', vout: 0, address: 'retA', amount: 0.3 }] }),
  });
  const { body } = await getStatus();
  assert.equal(body.earmarked_pegout_sbtc, 0);
  assert.equal(body.unreleased_pegout_sbtc, 0);
  assert.equal(body.free_sbtc_balance, 0.3);
  assert.equal(body.pegout_returns_awaiting_release, 0);
});

test('multiple peg-outs in every unreleased state are summed exactly; completed ones are excluded', async () => {
  const pegouts = {
    retA: { btc_dest: 'tb1a', created: 1 }, retB: { btc_dest: 'tb1b', created: 1 },
    retC: { btc_dest: 'tb1c', created: 1 }, retD: { btc_dest: 'tb1d', created: 1 },
  };
  const done = {
    // no entry for 'fresh': a 0-conf ("unsafe") return the scanner has not reached yet
    [doneKey('seq', 'bcast', 0)]: { stage: 'broadcast', txid: 'relB', inputs: [{ txid: 'r', vout: 0 }], at: 1 },
    [doneKey('seq', 'pinned', 1)]: { stage: 'pending', txid: null, pinned_inputs: [{ txid: 'r', vout: 1 }], pinned_blocked: 'x', at: 1 },
    [doneKey('seq', 'dust', 0)]: { stage: 'quarantined', txid: null, reason: 'below min', sats: 5000, at: 1 },
    [doneKey('seq', 'legacy', 0)]: 'releasing',
    [doneKey('seq', 'released', 0)]: { stage: 'done', txid: 'relDone', at: 1 },
    [doneKey('seq', 'releasedLegacy', 0)]: 'relTxLegacy',
  };
  const utxos = [
    { txid: 'fresh', vout: 0, address: 'retA', amount: 0.1, confirmations: 0 },
    { txid: 'bcast', vout: 0, address: 'retB', amount: 0.25, locked: true },      // visible only via listlockunspent
    { txid: 'pinned', vout: 1, address: 'retC', amount: 0.05, locked: true },
    { txid: 'dust', vout: 0, address: 'retD', amount: 0.00005 },
    { txid: 'legacy', vout: 0, address: 'retA', amount: 0.2 },
    { txid: 'released', vout: 0, address: 'retB', amount: 0.4 },
    { txid: 'releasedLegacy', vout: 0, address: 'retC', amount: 0.15 },
    { txid: 'float', vout: 0, address: 'bridgeFloat', amount: 0.5 },
    { txid: 'other', vout: 0, address: 'retA', amount: 9, asset: 'OTHER_ASSET' },   // not SBTC
  ];
  configure({ pegouts, done, seqrpc: makeSeq({ utxos, balance: 1.70005 }) });

  const owed = SATS(0.1) + SATS(0.25) + SATS(0.05) + SATS(0.00005) + SATS(0.2);
  assert.equal((await earmarkedPegoutUtxos()).sats, owed, 'status figure matches the credit-path earmark');

  const { code, body } = await getStatus();
  assert.equal(code, 200);
  assert.equal(body.bridge_sbtc_balance, 1.70005);
  assert.equal(body.earmarked_pegout_sbtc, 0.60005);
  assert.equal(body.earmarked_pegout_sbtc, owed / 1e8);
  assert.equal(body.unreleased_pegout_sbtc, 0.60005);
  assert.equal(body.free_sbtc_balance, 1.1);
  assert.equal(body.pegout_returns_awaiting_release, 5);
  assert.equal(body.earmark_error, null);
});

test('multiple peg-outs released over time: the earmark falls to exactly 0 once all complete', async () => {
  const pegouts = { retA: { btc_dest: 'tb1a', created: 1 }, retB: { btc_dest: 'tb1b', created: 1 } };
  const done = {};
  const seqrpc = makeSeq({ utxos: [
    { txid: 'r1', vout: 0, address: 'retA', amount: 0.12345678 },
    { txid: 'r2', vout: 3, address: 'retB', amount: 0.00000001 },
  ] });
  configure({ pegouts, done, seqrpc });

  let { body } = await getStatus();
  assert.equal(body.earmarked_pegout_sbtc, 0.12345679);
  assert.equal(body.pegout_returns_awaiting_release, 2);

  done[doneKey('seq', 'r1', 0)] = { stage: 'done', txid: 'rel1', at: 1 };
  ({ body } = await getStatus());
  assert.equal(body.earmarked_pegout_sbtc, 0.00000001);
  assert.equal(body.free_sbtc_balance, 0.12345678);

  done[doneKey('seq', 'r2', 3)] = { stage: 'done', txid: 'rel2', at: 1 };
  ({ body } = await getStatus());
  assert.equal(body.earmarked_pegout_sbtc, 0);
  assert.equal(body.unreleased_pegout_sbtc, 0);
  assert.equal(body.free_sbtc_balance, 0.12345679);
});

test('an unreleased peg-out whose return is no longer a wallet UTXO still counts as owed', async () => {
  const pegouts = { retA: { btc_dest: 'tb1a', created: 1 }, retB: { btc_dest: 'tb1b', created: 1 } };
  const done = {
    [doneKey('seq', 'held', 0)]: { stage: 'pending', txid: null, at: 1 },
    [doneKey('seq', 'gone', 1)]: { stage: 'broadcast', txid: 'relGone', at: 1 },          // amount from the wallet tx
    [doneKey('seq', 'goneQ', 0)]: { stage: 'quarantined', txid: null, reason: 'x', sats: 7000, at: 1 },
  };
  const seqrpc = makeSeq({
    utxos: [{ txid: 'held', vout: 0, address: 'retA', amount: 0.3 }],
    history: [{ txid: 'gone', vout: 1, address: 'retB', amount: 0.2 }],
  });
  configure({ pegouts, done, seqrpc });
  const { body } = await getStatus();
  assert.equal(body.earmarked_pegout_sbtc, 0.3, 'only held returns are locked / float-excluded');
  assert.equal(body.unreleased_pegout_sbtc, 0.50007, 'the full liability includes returns no longer held');
  assert.equal(body.free_sbtc_balance, 0);
  assert.equal(body.pegout_returns_awaiting_release, 3);
});

test('an unreleased peg-out whose amount cannot be resolved reports null, not a short figure', async () => {
  configure({
    pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
    done: { [doneKey('seq', 'unknownTx', 0)]: { stage: 'broadcast', txid: 'rel', at: 1 } },
    seqrpc: makeSeq({ utxos: [{ txid: 'float', vout: 0, address: 'bridgeFloat', amount: 1 }] }),
  });
  const { code, body } = await getStatus();
  assert.equal(code, 200);
  assert.equal(body.bridge_sbtc_balance, 1);
  assert.equal(body.earmarked_pegout_sbtc, null);
  assert.equal(body.unreleased_pegout_sbtc, null);
  assert.equal(body.free_sbtc_balance, null);
  assert.match(body.earmark_error, /non-wallet transaction/);
});

for (const [method, msg] of [['listunspent', 'connect ECONNREFUSED'], ['listlockunspent', 'Work queue depth exceeded'], ['gettransaction', 'node is warming up']]) {
  test(`${method} failure leaves /status up with null earmark figures and the reason`, async () => {
    configure({
      pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
      seqrpc: makeSeq({
        utxos: [{ txid: 'ret1', vout: 0, address: 'retA', amount: 0.3, locked: true }],
        balance: 0.3,
        fail: { [method]: msg },
      }),
    });
    const { code, body } = await getStatus();
    assert.equal(code, 200);
    assert.equal(body.ok, true);
    assert.equal(body.bridge_sbtc_balance, 0.3);
    assert.equal(body.earmarked_pegout_sbtc, null, 'never reported as 0 when the scan failed');
    assert.equal(body.unreleased_pegout_sbtc, null);
    assert.equal(body.free_sbtc_balance, null, 'free float unknown when the earmark is unknown');
    assert.equal(body.pegout_returns_awaiting_release, null);
    assert.ok(body.earmark_error.includes(msg));
  });
}

test('free_sbtc_balance is null when the SBTC balance itself is unavailable', async () => {
  configure({
    pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
    seqrpc: makeSeq({ utxos: [{ txid: 'ret1', vout: 0, address: 'retA', amount: 0.3 }], fail: { getbalance: 'boom' } }),
  });
  const { body } = await getStatus();
  assert.equal(body.bridge_sbtc_balance, null);
  assert.equal(body.earmarked_pegout_sbtc, 0.3);
  assert.equal(body.free_sbtc_balance, null);
});
