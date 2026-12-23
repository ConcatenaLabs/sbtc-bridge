// GET /status reports the SBTC owed to peg-outs still awaiting their BTC release.
//
// `earmarked_pegout_sbtc` must equal exactly what scanPegins locks and keeps out of the recyclable
// float: every peg-out return still held as a wallet UTXO whose release has not confirmed, at any
// confirmation depth, locked or not, in any in-flight state. Completed releases are free float and
// are excluded. `unreleased_pegout_sbtc` adds any unreleased peg-out whose return is no longer a
// wallet UTXO, so the liability is never under-reported. RPC failures, malformed RPC results and
// invalid amounts report all four figures as null with the reason, never 0 or a partial set.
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
// `override[method]` replaces a method's result: a function receives (params, real) where `real()`
// returns the result the honest wallet would have given.
function makeSeq({ utxos = [], history = [], balance, fail = {}, override = {} } = {}) {
  const coins = utxos.map((u) => ({ asset: SBTC, locked: false, confirmations: 1, ...u }));
  const all = [...coins, ...history.map((u) => ({ asset: SBTC, confirmations: 1, ...u }))];
  const real = async (method, params) => {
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
  return async (method, params) => {
    if (Object.hasOwn(override, method)) {
      const o = override[method];
      return typeof o === 'function' ? o(params, () => real(method, params)) : o;
    }
    return real(method, params);
  };
}

const btcrpc = async (m) => (m === 'getbalances' ? { mine: { trusted: 5 } } : []);

function configure({ pegins = {}, pegouts = {}, done = {}, seqrpc, btcrpc: btc = btcrpc, btcCfg = {}, limiter }) {
  __configureForTest({
    state: { pegins, pegouts, done, next_index: 0 },
    seqrpc, btcrpc: btc,
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: btcCfg,
    limiter,
  });
}

const EARMARK_FIELDS = ['earmarked_pegout_sbtc', 'free_sbtc_balance', 'unreleased_pegout_sbtc', 'pegout_returns_awaiting_release'];

// /status stays up (HTTP 200, ok) with all four earmark figures null and the reason in earmark_error.
function assertEarmarkNull(code, body, reason) {
  assert.equal(code, 200);
  assert.equal(body.ok, true);
  for (const f of EARMARK_FIELDS) assert.equal(body[f], null, f + ' must be null, never 0 or partial');
  assert.equal(typeof body.earmark_error, 'string');
  assert.match(body.earmark_error, reason);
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

test('an unavailable SBTC balance nulls all four earmark figures and reports the reason', async () => {
  configure({
    pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
    done: { [doneKey('seq', 'ret1', 0)]: { stage: 'pending', txid: null, at: 1 } },
    seqrpc: makeSeq({ utxos: [{ txid: 'ret1', vout: 0, address: 'retA', amount: 0.3 }], fail: { getbalance: 'boom' } }),
  });
  const { code, body } = await getStatus();
  assert.equal(body.bridge_sbtc_balance, null);
  assertEarmarkNull(code, body, /sbtc balance unavailable: .*boom/);
  assert.equal(body.reserve_btc, 5, 'the rest of /status is unaffected');
  assert.equal(body.sbtc_asset, SBTC);
});

test('a malformed SBTC balance nulls all four earmark figures and reports the reason', async () => {
  configure({
    pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
    seqrpc: makeSeq({ utxos: [{ txid: 'ret1', vout: 0, address: 'retA', amount: 0.3 }], override: { getbalance: 'lots' } }),
  });
  const { code, body } = await getStatus();
  assert.equal(body.bridge_sbtc_balance, null);
  assertEarmarkNull(code, body, /sbtc balance unavailable: unexpected getbalance response/);
});

// ---- malformed RPC results ---------------------------------------------------------------------

const ONE_LOCKED_RETURN = {
  pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
  utxos: [
    { txid: 'ret1', vout: 0, address: 'retA', amount: 0.3, locked: true },
    { txid: 'ret2', vout: 0, address: 'retA', amount: 0.2 },
  ],
};

for (const [name, override, reason] of [
  ['listunspent null', { listunspent: null }, /listunspent returned a non-array result/],
  ['listunspent object', { listunspent: { 0: {} } }, /listunspent returned a non-array result/],
  ['listunspent null entry', { listunspent: [null] }, /listunspent returned a malformed entry/],
  ['listlockunspent null', { listlockunspent: null }, /listlockunspent returned a non-array result/],
  ['listlockunspent string', { listlockunspent: 'ret1:0' }, /listlockunspent returned a non-array result/],
  ['listlockunspent outpoint without vout', { listlockunspent: [{ txid: 'ret1' }] }, /listlockunspent returned a malformed outpoint/],
  ['gettransaction null', { gettransaction: null }, /gettransaction returned a malformed result for locked ret1:0/],
  ['gettransaction without details', { gettransaction: { txid: 'ret1', confirmations: 3 } }, /gettransaction returned a malformed result/],
  ['gettransaction details not an array', { gettransaction: { confirmations: 3, details: {} } }, /gettransaction returned a malformed result/],
  ['gettransaction non-numeric confirmations', { gettransaction: (p, real) => real().then((t) => ({ ...t, confirmations: 'many' })) }, /non-numeric confirmations/],
]) {
  test(`${name}: /status reports null earmark figures and the credit path fails closed`, async () => {
    configure({ pegouts: ONE_LOCKED_RETURN.pegouts, seqrpc: makeSeq({ utxos: ONE_LOCKED_RETURN.utxos, balance: 0.5, override }) });
    await assert.rejects(earmarkedPegoutUtxos(), reason);
    const { code, body } = await getStatus();
    assert.equal(body.bridge_sbtc_balance, 0.5);
    assertEarmarkNull(code, body, reason);
  });
}

// ---- invalid amounts ---------------------------------------------------------------------------

for (const [name, amount] of [
  ['null', null], ['true', true], ['false', false], ['NaN', NaN], ['Infinity', Infinity],
  ['zero', 0], ['negative', -0.1], ['empty string', ''], ['non-numeric string', 'abc'], ['hex string', '0x10'],
  ['object', { value: 0.3 }], ['below one sat', 1e-9],
]) {
  test(`unlocked return amount ${name} is rejected, never coerced`, async () => {
    configure({
      pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
      seqrpc: makeSeq({ utxos: [{ txid: 'ret1', vout: 0, address: 'retA', amount }], balance: 1 }),
    });
    await assert.rejects(earmarkedPegoutUtxos(), /invalid amount .* for peg-out return ret1:0/);
    const { code, body } = await getStatus();
    assertEarmarkNull(code, body, /invalid amount/);
  });
}

test('a locked return whose wallet amount is null is rejected', async () => {
  configure({
    pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
    seqrpc: makeSeq({ utxos: [{ txid: 'ret1', vout: 0, address: 'retA', amount: null, locked: true }], balance: 1 }),
  });
  await assert.rejects(earmarkedPegoutUtxos(), /invalid amount null for peg-out return ret1:0/);
  const { code, body } = await getStatus();
  assertEarmarkNull(code, body, /invalid amount null/);
});

test('numeric-string amounts are accepted and summed in whole sats', async () => {
  configure({
    pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
    seqrpc: makeSeq({ utxos: [
      { txid: 'ret1', vout: 0, address: 'retA', amount: '0.10000001' },
      { txid: 'ret2', vout: 0, address: 'retA', amount: 0.2 },
    ], balance: 0.5 }),
  });
  assert.equal((await earmarkedPegoutUtxos()).sats, 30000001);
  const { body } = await getStatus();
  assert.equal(body.earmarked_pegout_sbtc, 0.30000001);
  assert.equal(body.free_sbtc_balance, 0.19999999);
  assert.equal(body.earmark_error, null);
});

for (const [name, sats] of [
  ['null', null], ['true', true], ['false', false], ['non-integer', 1.5], ['non-integer string', '12.5'],
  ['zero', 0], ['negative', -5000], ['NaN', NaN], ['unsafe integer', Number.MAX_SAFE_INTEGER + 2],
  ['non-numeric string', 'abc'], ['empty string', ''],
]) {
  test(`unreleased peg-out recorded sats ${name} is rejected, never coerced`, async () => {
    configure({
      pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
      done: { [doneKey('seq', 'goneQ', 0)]: { stage: 'quarantined', txid: null, reason: 'x', sats, at: 1 } },
      seqrpc: makeSeq({ utxos: [{ txid: 'float', vout: 0, address: 'bridgeFloat', amount: 1 }] }),
    });
    const { code, body } = await getStatus();
    assert.equal(body.bridge_sbtc_balance, 1);
    assertEarmarkNull(code, body, /invalid sats .* for unreleased peg-out seq:goneQ:0/);
  });
}

test('an unreleased peg-out recorded with whole-sat string sats is counted', async () => {
  configure({
    pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
    done: { [doneKey('seq', 'goneQ', 0)]: { stage: 'quarantined', txid: null, reason: 'x', sats: '7000', at: 1 } },
    seqrpc: makeSeq({ utxos: [{ txid: 'float', vout: 0, address: 'bridgeFloat', amount: 1 }] }),
  });
  const { body } = await getStatus();
  assert.equal(body.earmarked_pegout_sbtc, 0);
  assert.equal(body.unreleased_pegout_sbtc, 0.00007);
  assert.equal(body.pegout_returns_awaiting_release, 1);
});

test('a spent return whose wallet amount is malformed is rejected', async () => {
  configure({
    pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
    done: { [doneKey('seq', 'gone', 0)]: { stage: 'broadcast', txid: 'rel', at: 1 } },
    seqrpc: makeSeq({ history: [{ txid: 'gone', vout: 0, address: 'retA', amount: true }], balance: 1 }),
  });
  const { code, body } = await getStatus();
  assertEarmarkNull(code, body, /invalid amount true for unreleased peg-out seq:gone:0/);
});

test('a spent return whose gettransaction result is malformed is rejected', async () => {
  configure({
    pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
    done: { [doneKey('seq', 'gone', 0)]: { stage: 'broadcast', txid: 'rel', at: 1 } },
    seqrpc: makeSeq({ utxos: [{ txid: 'float', vout: 0, address: 'bridgeFloat', amount: 1 }], override: { gettransaction: null } }),
  });
  const { code, body } = await getStatus();
  assertEarmarkNull(code, body, /gettransaction returned a malformed result for seq:gone:0/);
});

// ---- returns no longer held as wallet coins ----------------------------------------------------

test('spent pending, pinned and legacy returns count as owed at their wallet amount', async () => {
  const pegouts = { retA: { btc_dest: 'tb1a', created: 1 }, retB: { btc_dest: 'tb1b', created: 1 } };
  const done = {
    [doneKey('seq', 'spentPending', 0)]: { stage: 'pending', txid: null, at: 1 },
    [doneKey('seq', 'spentPinned', 2)]: { stage: 'pending', txid: null, pinned_inputs: [{ txid: 'r', vout: 0 }], pinned_blocked: 'x', at: 1 },
    [doneKey('seq', 'spentLegacy', 1)]: 'releasing',
  };
  configure({ pegouts, done, seqrpc: makeSeq({
    utxos: [{ txid: 'float', vout: 0, address: 'bridgeFloat', amount: 1 }],
    history: [
      { txid: 'spentPending', vout: 0, address: 'retA', amount: 0.1 },
      { txid: 'spentPinned', vout: 2, address: 'retB', amount: 0.02 },
      { txid: 'spentLegacy', vout: 1, address: 'retA', amount: 0.003 },
    ],
  }) });
  const { body } = await getStatus();
  assert.equal(body.earmarked_pegout_sbtc, 0, 'no longer held, so nothing to lock');
  assert.equal(body.unreleased_pegout_sbtc, 0.123);
  assert.equal(body.free_sbtc_balance, 1);
  assert.equal(body.pegout_returns_awaiting_release, 3);
  assert.equal(body.earmark_error, null);
});

for (const [name, entry] of [
  ['pending', { stage: 'pending', txid: null, at: 1 }],
  ['pinned', { stage: 'pending', txid: null, pinned_inputs: [{ txid: 'r', vout: 0 }], pinned_blocked: 'x', at: 1 }],
  ['legacy', 'releasing'],
  ['legacy crediting placeholder', ''],
]) {
  test(`an unresolvable spent ${name} return reports null, not a short figure`, async () => {
    configure({
      pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
      done: { [doneKey('seq', 'lost', 0)]: entry },
      seqrpc: makeSeq({
        utxos: [{ txid: 'float', vout: 0, address: 'bridgeFloat', amount: 1 }],
        // the wallet knows the tx, but not as an SBTC receive to a peg-out address at that vout
        history: [{ txid: 'lost', vout: 1, address: 'retA', amount: 0.4 }],
      }),
    });
    const { code, body } = await getStatus();
    assert.equal(body.bridge_sbtc_balance, 1);
    assertEarmarkNull(code, body, /cannot resolve unreleased peg-out amount for seq:lost:0/);
  });
}

// ---- multiple outputs and duplicate enumeration ------------------------------------------------

test('multiple peg-out outputs of one tx are each earmarked once; other outputs of it are not', async () => {
  const pegouts = { retA: { btc_dest: 'tb1a', created: 1 }, retB: { btc_dest: 'tb1b', created: 1 } };
  configure({ pegouts, done: { [doneKey('seq', 'multi', 3)]: { stage: 'done', txid: 'rel', at: 1 } }, seqrpc: makeSeq({ utxos: [
    { txid: 'multi', vout: 0, address: 'retA', amount: 0.1 },
    { txid: 'multi', vout: 1, address: 'retB', amount: 0.02, locked: true },
    { txid: 'multi', vout: 2, address: 'retA', amount: 0.003, locked: true },
    { txid: 'multi', vout: 3, address: 'retB', amount: 0.5 },                     // released: free float
    { txid: 'multi', vout: 4, address: 'bridgeFloat', amount: 0.25 },             // change, not a return
  ] }) });
  const em = await earmarkedPegoutUtxos();
  assert.deepEqual(em.outpoints.map((o) => o.txid + ':' + o.vout).sort(), ['multi:0', 'multi:1', 'multi:2']);
  assert.equal(em.sats, 12300000);
  const { body } = await getStatus();
  assert.equal(body.bridge_sbtc_balance, 0.873);
  assert.equal(body.earmarked_pegout_sbtc, 0.123);
  assert.equal(body.unreleased_pegout_sbtc, 0.123);
  assert.equal(body.free_sbtc_balance, 0.75);
  assert.equal(body.pegout_returns_awaiting_release, 3);
});

test('an outpoint enumerated more than once is earmarked exactly once', async () => {
  const pegouts = { retA: { btc_dest: 'tb1a', created: 1 } };
  const utxos = [
    { txid: 'dupU', vout: 0, address: 'retA', amount: 0.1 },
    { txid: 'dupL', vout: 1, address: 'retA', amount: 0.02, locked: true },
  ];
  configure({ pegouts, seqrpc: makeSeq({ utxos, balance: 1, override: {
    // listunspent repeats its coin; listlockunspent repeats its own outpoint and also reports the unlocked one
    listunspent: (p, real) => real().then((r) => [...r, ...r]),
    listlockunspent: (p, real) => real().then((r) => [...r, ...r, { txid: 'dupU', vout: 0 }]),
    // gettransaction lists the same receive twice
    gettransaction: (p, real) => real().then((t) => ({ ...t, details: [...t.details, ...t.details] })),
  } }) });
  const em = await earmarkedPegoutUtxos();
  assert.deepEqual(em.outpoints.map((o) => o.txid + ':' + o.vout).sort(), ['dupL:1', 'dupU:0']);
  assert.equal(em.sats, 12000000);
  const { body } = await getStatus();
  assert.equal(body.earmarked_pegout_sbtc, 0.12);
  assert.equal(body.unreleased_pegout_sbtc, 0.12);
  assert.equal(body.pegout_returns_awaiting_release, 2);
  assert.equal(body.free_sbtc_balance, 0.88);
});

test('free_sbtc_balance is clamped to 0 when the balance is below the earmark', async () => {
  configure({
    pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
    seqrpc: makeSeq({ utxos: [{ txid: 'ret1', vout: 0, address: 'retA', amount: 0.3 }], balance: 0.1 }),
  });
  const { body } = await getStatus();
  assert.equal(body.bridge_sbtc_balance, 0.1);
  assert.equal(body.earmarked_pegout_sbtc, 0.3);
  assert.equal(body.free_sbtc_balance, 0);
  assert.equal(body.earmark_error, null);
});

// ---- existing /status keys ---------------------------------------------------------------------

const DESC = "wsh(sortedmulti(2,[aaaaaaaa/48'/1'/0'/2']tpubA/0/*,[bbbbbbbb/48'/1'/0'/2']tpubB/0/*))";
const EXISTING = {
  pegins: { btcA: { seq_recipient: 'seqR1', created: 1 }, btcB: { seq_recipient: 'seqR2', created: 1 } },
  done: { 'btc:d1:0': { stage: 'done', txid: 'c1', at: 1 }, 'btc:d2:0': { stage: 'pending', txid: null, at: 1 } },
  btcrpc: async (m) => {
    if (m === 'getbalances') return { mine: { trusted: 5 } };
    if (m === 'listunspent') return [{ address: 'res1', amount: 2 }, { address: 'res2', amount: 3 }, { address: 'res1', amount: 1 }];
    throw new Error('unexpected btc rpc ' + m);
  },
  limiter: { load: () => null, reconcile: async () => null, view: () => ({ state: 'ready', allowance_per_window: '100' }) },
};

for (const [name, seqOpts, earmarkOk] of [
  ['when the earmark succeeds', {}, true],
  ['when the SBTC balance fails', { fail: { getbalance: 'wallet locked' } }, false],
  ['when the earmark scan fails', { override: { listlockunspent: null } }, false],
]) {
  test(`existing /status keys are preserved ${name}`, async () => {
    configure({
      pegins: EXISTING.pegins,
      pegouts: { retA: { btc_dest: 'tb1a', created: 1 } },
      done: { ...EXISTING.done, [doneKey('seq', 'ret1', 0)]: { stage: 'pending', txid: null, at: 1 } },
      seqrpc: makeSeq({ utxos: [{ txid: 'ret1', vout: 0, address: 'retA', amount: 0.3 }], balance: 1, ...seqOpts }),
      btcrpc: EXISTING.btcrpc, btcCfg: { multisig_desc: DESC }, limiter: EXISTING.limiter,
    });
    const { code, body } = await getStatus();
    assert.equal(code, 200);
    assert.equal(body.ok, true);
    assert.equal(body.pegins, 2);
    assert.equal(body.pegouts, 1);
    assert.equal(body.processed, 3);
    assert.deepEqual(body.mint_limiter, { state: 'ready', allowance_per_window: '100' });
    assert.equal(body.reserve_btc, 5);
    assert.deepEqual(body.reserve_addresses, [{ address: 'res1', amount_btc: 3 }, { address: 'res2', amount_btc: 3 }]);
    assert.equal(body.reserve_custody, DESC);
    assert.equal(body.sbtc_asset, SBTC);
    for (const f of [...EARMARK_FIELDS, 'earmark_error', 'bridge_sbtc_balance']) assert.ok(Object.hasOwn(body, f), f);
    if (earmarkOk) {
      assert.equal(body.bridge_sbtc_balance, 1);
      assert.equal(body.earmarked_pegout_sbtc, 0.3);
      assert.equal(body.free_sbtc_balance, 0.7);
      assert.equal(body.earmark_error, null);
    } else {
      assertEarmarkNull(code, body, /wallet locked|listlockunspent/);
    }
  });
}
