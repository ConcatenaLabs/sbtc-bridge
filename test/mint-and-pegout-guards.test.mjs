// Address validation (/pegin & /pegout), wrap deposit address deduplication,
// mint_txid persistence across failed sends, explicit SBTC getbalance (no error
// swallowing), min_pegout_sats dust quarantine, and broadcast -> confirmed
// peg-out float locking tests.
//
// Run: node --test test/mint-and-pegout-guards.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  scanPegins, scanPegouts, reconcileOnBoot, earmarkedPegoutUtxos, pegOutStatus,
  sbtcBalance, handleHttpRequest,
  doneEntry, doneKey, isCompleted, isQuarantined, __configureForTest,
} from '../bridge.mjs';

const SBTC = 'aa'.repeat(32);
const FEE = 'bb'.repeat(32);

function withServer(fn) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handleHttpRequest);
    srv.listen(0, '127.0.0.1', async () => {
      const base = `http://127.0.0.1:${srv.address().port}`;
      try { resolve(await fn(base)); }
      catch (e) { reject(e); }
      finally { srv.close(); }
    });
  });
}

async function postJson(base, path, body) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

// =============================================================================
// 1. /pegin validation (isvalid && confidential), deduplication, & /pegout validation
// =============================================================================

test('POST /pegin validates seq_recipient (isvalid && confidential) and deduplicates deposit addresses per recipient', async () => {
  const CONF_ADDR_1 = 'tsqb1qqconfidentialrecipientone000000000000000000000';
  const CONF_ADDR_2 = 'tsqb1qqconfidentialrecipienttwo000000000000000000000';
  const PLAIN_ADDR = 'tb1qunconfidentialaddress0000000000000000';

  const state = { pegins: {}, pegouts: {}, done: {}, next_index: 0 };
  let btcAddrSeq = 0;
  const seqrpc = async (method, params) => {
    if (method === 'validateaddress') {
      const a = params[0];
      if (a === CONF_ADDR_1) return { isvalid: true, confidential_key: '02' + '11'.repeat(32), unconfidential: PLAIN_ADDR };
      if (a === CONF_ADDR_2) return { isvalid: true, isconfidential: true };
      if (a === PLAIN_ADDR) return { isvalid: true, confidential_key: '', isconfidential: false };
      return { isvalid: false };
    }
    throw new Error('unexpected seq rpc ' + method);
  };
  const btcrpc = async (method) => {
    if (method === 'getnewaddress') return 'tb1qreserve' + (++btcAddrSeq);
    throw new Error('unexpected btc rpc ' + method);
  };

  __configureForTest({ state, seqrpc, btcrpc, seq: { sbtc_asset: SBTC, fee_asset: FEE, require_confidential: true }, btc: {} });

  await withServer(async (base) => {
    // Invalid recipient -> 400, zero deposit addresses allocated.
    const bad = await postJson(base, '/pegin', { seq_recipient: 'not-a-valid-address' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.ok, false);
    assert.equal(btcAddrSeq, 0);

    // Unconfidential recipient rejected when seq.require_confidential is true.
    const plainRejected = await postJson(base, '/pegin', { seq_recipient: PLAIN_ADDR });
    assert.equal(plainRejected.status, 400);
    assert.equal(plainRejected.body.ok, false);
    assert.equal(btcAddrSeq, 0);

    // By default (require_confidential unset/false), valid non-confidential addresses are accepted.
    __configureForTest({ state, seqrpc, btcrpc, seq: { sbtc_asset: SBTC, fee_asset: FEE }, btc: {} });
    const plainOk = await postJson(base, '/pegin', { seq_recipient: PLAIN_ADDR });
    assert.equal(plainOk.status, 200);
    assert.equal(plainOk.body.deposit_address, 'tb1qreserve1');
    assert.equal(btcAddrSeq, 1);

    // Valid confidential recipient (sequentiad confidential_key form) -> 200.
    const ok1 = await postJson(base, '/pegin', { seq_recipient: CONF_ADDR_1 });
    assert.equal(ok1.status, 200);
    assert.equal(ok1.body.deposit_address, 'tb1qreserve2');
    assert.equal(btcAddrSeq, 2);

    // Repeated /pegin calls for the same seq_recipient return the existing deposit address (no keypool drain).
    for (let i = 0; i < 5; i++) {
      const again = await postJson(base, '/pegin', { seq_recipient: '  ' + CONF_ADDR_1 + '  ' });
      assert.equal(again.status, 200);
      assert.equal(again.body.deposit_address, 'tb1qreserve2');
    }
    assert.equal(btcAddrSeq, 2, 'getnewaddress called only once for repeated recipient registrations');
    assert.equal(Object.keys(state.pegins).length, 2);

    // Distinct confidential recipient (isconfidential boolean form) allocates a third address.
    const ok2 = await postJson(base, '/pegin', { seq_recipient: CONF_ADDR_2 });
    assert.equal(ok2.status, 200);
    assert.equal(ok2.body.deposit_address, 'tb1qreserve3');
    assert.equal(btcAddrSeq, 3);

    // Concurrent simultaneous /pegin requests for a brand-new recipient coalesce onto a single getnewaddress call.
    const CONF_ADDR_3 = 'tsqb1qqconfidentialrecipientthree0000000000000000000';
    __configureForTest({
      state,
      seq: { sbtc_asset: SBTC, fee_asset: FEE },
      btc: {},
      seqrpc: async (method, params) => {
        if (method === 'validateaddress') {
          await new Promise((r) => setTimeout(r, 15));
          return { isvalid: params[0] === CONF_ADDR_3, isconfidential: params[0] === CONF_ADDR_3 };
        }
        throw new Error('unexpected ' + method);
      },
      btcrpc: async (method) => {
        if (method === 'getnewaddress') {
          await new Promise((r) => setTimeout(r, 15));
          return 'tb1qreserve' + (++btcAddrSeq);
        }
        throw new Error('unexpected ' + method);
      },
    });
    const concurrent = await Promise.all([
      postJson(base, '/pegin', { seq_recipient: CONF_ADDR_3 }),
      postJson(base, '/pegin', { seq_recipient: '  ' + CONF_ADDR_3 + ' ' }),
      postJson(base, '/pegin', { seq_recipient: CONF_ADDR_3 }),
    ]);
    for (const c of concurrent) {
      assert.equal(c.status, 200);
      assert.equal(c.body.deposit_address, 'tb1qreserve4');
    }
    assert.equal(btcAddrSeq, 4, 'simultaneous requests allocated only ONE deposit address');
  });
});

test('POST /pegout validates btc_dest via Bitcoin validateaddress and rejects invalid addresses', async () => {
  const VALID_BTC = 'tb1qvalidbitcoindestination00000000000000';
  const state = { pegins: {}, pegouts: {}, done: {}, next_index: 0 };
  let seqAddrSeq = 0;
  const seqrpc = async (method) => {
    if (method === 'getnewaddress') return 'seqRet' + (++seqAddrSeq);
    throw new Error('unexpected seq rpc ' + method);
  };
  const btcrpc = async (method, params) => {
    if (method === 'validateaddress') return { isvalid: params[0] === VALID_BTC };
    throw new Error('unexpected btc rpc ' + method);
  };

  __configureForTest({ state, seqrpc, btcrpc, seq: { sbtc_asset: SBTC, fee_asset: FEE }, btc: {} });

  await withServer(async (base) => {
    const bad = await postJson(base, '/pegout', { btc_dest: '0xNotABitcoinAddress' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.ok, false);
    assert.equal(seqAddrSeq, 0);
    assert.equal(Object.keys(state.pegouts).length, 0);

    const ok = await postJson(base, '/pegout', { btc_dest: VALID_BTC });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.sbtc_address, 'seqRet1');
    assert.equal(seqAddrSeq, 1);
  });
});

// =============================================================================
// 2. Explicit SBTC getbalance (label vs hex, never swallow RPC errors) & mint_txid idempotency
// =============================================================================

test('sbtcBalance queries explicit SBTC asset, resolves scalar/hex/label safely, and never swallows RPC errors', async () => {
  let seenParams = null;

  // Scalar numeric response (sequentiad with explicit assetlabel param).
  __configureForTest({
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    seqrpc: async (method, params) => {
      assert.equal(method, 'getbalance');
      seenParams = params;
      return 0.75;
    },
  });
  assert.equal(await sbtcBalance(), 0.75);
  assert.equal(seenParams[0], '*');
  assert.equal(seenParams[1], 0);
  assert.equal(seenParams[2], false);
  assert.equal(seenParams.at(-1), SBTC);

  // Ticker-labeled map response resolved via dumpassetlabels.
  __configureForTest({
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    seqrpc: async (method) => {
      if (method === 'getbalance') return { SBTC: 1.5, USDX: 50 };
      if (method === 'dumpassetlabels') return { SBTC };
      throw new Error('unexpected ' + method);
    },
  });
  assert.equal(await sbtcBalance(), 1.5);

  // RPC failure MUST throw — scanPegins must NOT treat an error as held = 0 and over-mint.
  let reissued = 0;
  const state = { pegins: { dep1: { seq_recipient: 'tsqb1rcpt', created: 1 } }, pegouts: {}, done: {}, next_index: 0 };
  __configureForTest({
    state,
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: {},
    seqrpc: async (method) => {
      if (method === 'getbalance') throw new Error('wallet RPC timeout');
      if (method === 'reissueasset') { reissued++; return { txid: 'bad-mint', vin: 0 }; }
      if (method === 'listtransactions') return [];
      throw new Error('unexpected ' + method);
    },
    btcrpc: async (method) => {
      if (method === 'listunspent') return [{ txid: 'd1', vout: 0, address: 'dep1', amount: 0.5, confirmations: 6 }];
      if (method === 'lockunspent') return true;
      if (method === 'listtransactions') return [];
      throw new Error('unexpected ' + method);
    },
  });
  await scanPegins();
  assert.equal(reissued, 0, 'getbalance failure must fail closed and NEVER trigger reissueasset');
  assert.equal(doneEntry(doneKey('btc', 'd1', 0)), undefined, 'cleared cleanly after pre-mint failure');
});

test('reissueasset persists pending.mint_txid immediately, never overwrites it on retry, and isolates concurrent deposits', async () => {
  const state = {
    pegins: {
      dep1: { seq_recipient: 'tsqb1rcpt1', created: 1 },
      dep2: { seq_recipient: 'tsqb1rcpt2', created: 1 },
    },
    pegouts: {}, done: {}, next_index: 0,
  };
  let held = 0;
  let mintCount = 0;
  let failRcpt1Send = true;
  const sent = [];

  const seqrpc = async (method, params) => {
    if (method === 'getbalance') return held;
    if (method === 'reissueasset') {
      const amt = Number(params[1]);
      held += amt;
      return { txid: 'reissue-tx-' + (++mintCount), vin: 0 }; // real sequentiad object return shape
    }
    if (method === 'sendtoaddress') {
      const [rcpt, amt, comment] = params;
      if (rcpt === 'tsqb1rcpt1' && failRcpt1Send) throw new Error('transient wallet blinding error');
      if (held + 1e-9 < Number(amt)) throw new Error('Insufficient funds');
      held = Number((held - Number(amt)).toFixed(8));
      const txid = 'send-tx-' + (sent.length + 1);
      sent.push({ txid, category: 'send', comment, address: rcpt, amount: amt });
      return txid;
    }
    if (method === 'listtransactions') return sent.slice().reverse();
    throw new Error('unexpected seq rpc ' + method);
  };
  const deposits = [{ txid: 'btcTx1', vout: 0, address: 'dep1', amount: 0.4, confirmations: 6 }];
  const btcrpc = async (method) => {
    if (method === 'listunspent') return deposits;
    if (method === 'lockunspent') return true;
    if (method === 'listtransactions') return [];
    throw new Error('unexpected btc rpc ' + method);
  };

  __configureForTest({ state, seqrpc, btcrpc, seq: { sbtc_asset: SBTC, fee_asset: FEE }, btc: {} });
  const key1 = doneKey('btc', 'btcTx1', 0);
  const key2 = doneKey('btc', 'btcTx2', 0);

  // Tick 1: reissueasset mints 0.4 SBTC, sendtoaddress fails -> mint_txid persisted immediately.
  await scanPegins();
  assert.equal(mintCount, 1);
  assert.equal(doneEntry(key1).mint_txid, 'reissue-tx-1');
  assert.equal(doneEntry(key1).stage, 'pending');

  // Ticks 2..4 + boot reconcile while sendtoaddress still fails -> NEVER re-mints, NEVER overwrites mint_txid.
  await reconcileOnBoot();
  assert.equal(doneEntry(key1).mint_txid, 'reissue-tx-1');
  for (let i = 0; i < 3; i++) await scanPegins();
  assert.equal(mintCount, 1, 'never re-mints across repeated failed delivery ticks');
  assert.equal(doneEntry(key1).mint_txid, 'reissue-tx-1');

  // Concurrent Deposit 2 arrives while Deposit 1's 0.4 SBTC is still pending delivery:
  // Deposit 2 must NOT consume Deposit 1's reserved 0.4 SBTC as free float.
  deposits.push({ txid: 'btcTx2', vout: 0, address: 'dep2', amount: 0.4, confirmations: 6 });
  await scanPegins();
  assert.equal(mintCount, 2, 'second deposit mints its own backing rather than stealing pending mint');
  assert.ok(isCompleted(key2));
  assert.equal(held, 0.4, 'Deposit 1 minted coins remain intact in wallet');

  // Deposit 1 send recovers -> delivers the already-minted 0.4 SBTC with zero new mints.
  failRcpt1Send = false;
  await scanPegins();
  assert.equal(mintCount, 2, 'still only 2 total mints for 2 deposits');
  assert.ok(isCompleted(key1));
  assert.equal(held, 0);
});

// =============================================================================
// 3. min_pegout_sats quarantine & broadcast -> confirmed float protection
// =============================================================================

test('scanPegouts quarantines sub-min_pegout_sats dust and invalid addresses, but retries transient fee/funding errors', async () => {
  const state = {
    pegins: {},
    pegouts: {
      retDust: { btc_dest: 'tb1qvalid', created: 1 },
      retBadAddr: { btc_dest: 'legacy-invalid-dest', created: 1 },
      retFeeSpike: { btc_dest: 'tb1qvalidspike', created: 1 },
    },
    done: {}, next_index: 0,
  };
  let psbtCalls = 0;
  let spikeActive = true;
  const seqUtxos = [
    { txid: 'dustTx', vout: 0, address: 'retDust', amount: 0.00005000, asset: SBTC }, // 5,000 sats < 10,000 floor
    { txid: 'badDestTx', vout: 0, address: 'retBadAddr', amount: 0.05, asset: SBTC }, // invalid dest -> permanent quarantine
    { txid: 'spikeTx', vout: 0, address: 'retFeeSpike', amount: 0.02, asset: SBTC },  // valid >= floor, temporary fee spike -> retry!
  ];
  const seqrpc = async (method) => {
    if (method === 'listunspent') return seqUtxos;
    if (method === 'listlockunspent') return [];
    if (method === 'listreceivedbyaddress') return [{ address: 'retDust', txids: ['dustTx'] }];
    if (method === 'gettransaction') {
      return { confirmations: 6, details: [{ address: 'retDust', category: 'receive', amount: 0.00005, vout: 0, asset: SBTC }] };
    }
    throw new Error('unexpected seq rpc ' + method);
  };
  const btcrpc = async (method, params) => {
    if (method === 'walletcreatefundedpsbt') {
      psbtCalls++;
      const outAddr = Object.keys(params[1][0])[0];
      if (outAddr === 'legacy-invalid-dest') {
        throw new Error('walletcreatefundedpsbt: Invalid Bitcoin address: legacy-invalid-dest');
      }
      if (outAddr === 'tb1qvalidspike' && spikeActive) {
        throw new Error('walletcreatefundedpsbt: Fee exceeds maximum configured by user ( or Transaction amount too small to pay fee )');
      }
      return { psbt: 'p0' };
    }
    if (method === 'walletprocesspsbt') return { psbt: 'p1' };
    if (method === 'finalizepsbt') return { complete: true, hex: 'BEEF' };
    if (method === 'decoderawtransaction') return { txid: 'spikeRelTx', vin: [{ txid: 'resIn', vout: 0 }] };
    if (method === 'sendrawtransaction') return 'spikeRelTx';
    if (method === 'gettransaction') return { txid: 'spikeRelTx', confirmations: 1 };
    throw new Error('unexpected btc rpc ' + method);
  };

  __configureForTest({
    state, seqrpc, btcrpc,
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: { change_addr: 'tb1qchg', min_pegout_sats: 10000 },
  });

  const dustKey = doneKey('seq', 'dustTx', 0);
  const badKey = doneKey('seq', 'badDestTx', 0);
  const spikeKey = doneKey('seq', 'spikeTx', 0);

  await scanPegouts();
  assert.equal(isQuarantined(dustKey), true, 'sub-minimum peg-out moved to terminal quarantine');
  assert.equal(isQuarantined(badKey), true, 'invalid destination moved to terminal quarantine');
  assert.equal(isQuarantined(spikeKey), false, 'transient fee-spike error must NOT permanently quarantine valid peg-out');
  assert.equal(doneEntry(spikeKey), undefined, 'transient fee-spike error cleared sentinel for retry');
  assert.equal(psbtCalls, 2, 'dust skipped PSBT; badDest and spikeTx attempted PSBT');

  // Fee spike subsides -> spikeTx succeeds on retry while quarantined dustKey & badKey are never retried!
  spikeActive = false;
  await scanPegouts();
  assert.equal(psbtCalls, 3, 'only spikeTx retried PSBT; quarantined entries made 0 calls');
  assert.equal(doneEntry(spikeKey).stage, 'broadcast');
  await scanPegouts();
  assert.equal(doneEntry(spikeKey).stage, 'done');

  // pegOutStatus surfaces quarantined state clearly, and earmarkedPegoutUtxos keeps quarantined funds locked.
  const st = await pegOutStatus('retDust');
  assert.equal(st.returns[0].state, 'quarantined');
  const earmark = await earmarkedPegoutUtxos();
  assert.equal(earmark.outpoints.length, 2, 'quarantined returns remain earmarked for manual resolution');
});

test('broadcast peg-out locks returned SBTC float at 0-conf, advances broadcast -> done even while locked in sequentiad, and recycles float ONLY after Bitcoin confirmation', async () => {
  const state = {
    pegins: { depAddr: { seq_recipient: 'tsqb1rcpt', created: 1 } },
    pegouts: { retAddr: { btc_dest: 'tb1qdest', created: 1 } },
    done: {}, next_index: 0,
  };

  // Bridge wallet holds 0.5 SBTC returned to retAddr; listunspent hides locked coins like real sequentiad!
  const walletUtxos = [{ txid: 'ret1', vout: 0, address: 'retAddr', amount: 0.5, asset: SBTC, locked: false }];
  const reissued = [];
  const sent = [];
  let releaseConfirmations = 0;
  let releaseBroadcast = false;

  const seqrpc = async (method, params) => {
    if (method === 'listunspent') {
      const [, , addrs] = params;
      return walletUtxos.filter((u) => !u.locked && (!addrs || !addrs.length || addrs.includes(u.address)));
    }
    if (method === 'listlockunspent') {
      return walletUtxos.filter((u) => u.locked).map((u) => ({ txid: u.txid, vout: u.vout }));
    }
    if (method === 'lockunspent') {
      const [unlock, ops] = params;
      if (unlock === true && !ops) { for (const u of walletUtxos) u.locked = false; return true; }
      for (const op of ops || []) {
        const u = walletUtxos.find((x) => x.txid === op.txid && x.vout === op.vout);
        if (u) u.locked = (unlock === false);
      }
      return true;
    }
    if (method === 'getbalance') {
      return walletUtxos.reduce((a, u) => a + u.amount, 0);
    }
    if (method === 'reissueasset') {
      const amt = Number(params[1]);
      reissued.push(amt);
      walletUtxos.push({ txid: 'mint-' + reissued.length, vout: 0, address: 'bridge', amount: amt, asset: SBTC, locked: false });
      return { txid: 'mint-' + reissued.length, vin: 0 };
    }
    if (method === 'sendtoaddress') {
      const [addr, amt, comment] = params;
      const idx = walletUtxos.findIndex((u) => !u.locked && u.amount >= amt);
      if (idx < 0) throw new Error('Insufficient unlocked funds');
      walletUtxos.splice(idx, 1);
      sent.push({ txid: 'send-' + (sent.length + 1), category: 'send', comment, address: addr, amount: amt });
      return 'send-' + sent.length;
    }
    if (method === 'listtransactions') return sent.slice().reverse();
    if (method === 'listreceivedbyaddress') return [{ address: 'retAddr', txids: ['ret1'] }];
    if (method === 'gettransaction') {
      const match = walletUtxos.filter((u) => u.txid === params[0]);
      return {
        txid: params[0],
        confirmations: 6,
        details: match.length
          ? match.map((u) => ({ address: u.address, category: 'receive', amount: u.amount, vout: u.vout, asset: u.asset }))
          : [{ address: 'retAddr', category: 'receive', amount: 0.5, vout: 0, asset: SBTC }],
      };
    }
    throw new Error('unexpected seq rpc ' + method);
  };

  const btcDeposits = [];
  const btcrpc = async (method, params) => {
    if (method === 'listunspent') return btcDeposits.filter((u) => !u.locked);
    if (method === 'lockunspent') {
      const [unlock, ops] = params;
      if (unlock === true && !ops) { for (const u of btcDeposits) u.locked = false; return true; }
      for (const op of ops || []) {
        const u = btcDeposits.find((x) => x.txid === op.txid && x.vout === op.vout);
        if (u) u.locked = (unlock === false);
      }
      return true;
    }
    if (method === 'listtransactions') {
      return btcDeposits.map((u) => ({ txid: u.txid, vout: u.vout, address: u.address, category: 'receive', amount: u.amount, confirmations: u.confirmations }));
    }
    if (method === 'walletcreatefundedpsbt') return { psbt: 'p0' };
    if (method === 'walletprocesspsbt') return { psbt: 'p1' };
    if (method === 'finalizepsbt') return { complete: true, hex: 'BEEF' };
    if (method === 'decoderawtransaction') return { txid: 'btcRel1', vin: [{ txid: 'resIn', vout: 0 }] };
    if (method === 'sendrawtransaction') { releaseBroadcast = true; return 'btcRel1'; }
    if (method === 'gettransaction') {
      if (params[0] === 'btcRel1' && releaseBroadcast) return { txid: 'btcRel1', confirmations: releaseConfirmations };
      throw new Error('Invalid or non-wallet transaction id');
    }
    throw new Error('unexpected btc rpc ' + method);
  };

  __configureForTest({ state, seqrpc, btcrpc, seq: { sbtc_asset: SBTC, fee_asset: FEE }, btc: { change_addr: 'tb1qchg' } });
  const pegoutKey = doneKey('seq', 'ret1', 0);

  // 1) Broadcast peg-out: enters 'broadcast' state (0-conf), NOT 'done'.
  await scanPegouts();
  assert.equal(doneEntry(pegoutKey).stage, 'broadcast');
  assert.equal((await pegOutStatus('retAddr')).returns[0].state, 'broadcast');
  assert.equal((await earmarkedPegoutUtxos()).sats, 50000000, '0-conf broadcast peg-out return remains earmarked');

  // 2) A 0.5 BTC peg-in arrives while the peg-out BTC tx is STILL 0-conf:
  //    scanPegins LOCKS ret1 (so listunspent now returns [] for ret1!) and mints fresh 0.5 SBTC.
  btcDeposits.push({ txid: 'depWhile0Conf', vout: 0, address: 'depAddr', amount: 0.5, confirmations: 6, locked: false });
  await scanPegins();
  assert.deepEqual(reissued, [0.5], 'minted fresh 0.5 SBTC instead of recycling 0-conf peg-out float');
  assert.equal(walletUtxos.find((u) => u.txid === 'ret1')?.locked, true, 'ret1 is locked in sequentiad (hidden from listunspent)');

  // 3) Bitcoin confirms btcRel1 WHILE ret1 is locked and hidden from listunspent:
  //    scanPegouts advances 'broadcast' -> 'done' directly from STATE.done and unlocks ret1!
  releaseConfirmations = 1;
  await scanPegouts();
  assert.equal(doneEntry(pegoutKey).stage, 'done', 'advanced broadcast -> done directly from saved state while ret1 was locked');
  assert.equal(walletUtxos.find((u) => u.txid === 'ret1')?.locked, false, 'ret1 unlocked immediately on confirmation');
  assert.equal((await earmarkedPegoutUtxos()).sats, 0);

  btcDeposits.push({ txid: 'depAfterConfirm', vout: 0, address: 'depAddr', amount: 0.5, confirmations: 6, locked: false });
  await scanPegins();
  assert.deepEqual(reissued, [0.5], 'recycled confirmed peg-out float — zero new minting');
  assert.equal(walletUtxos.length, 0, 'ret1 float consumed cleanly after BTC release confirmed');
});

test('confirmed limiter mint followed by sendtoaddress failure preserves mint_txid and delivers on retry without re-minting', async () => {
  const key = doneKey('btc', 'cc'.repeat(32), 0);
  const state = {
    pegins: { depo: { seq_recipient: 'tsqb1user', created: 1 } },
    pegouts: {},
    done: { [key]: { stage: 'pending', txid: null, mint_txid: 'lim-mint-1', mint_atoms: '60000000', mint_kind: 'limiter', at: 1 } },
    next_index: 0,
  };
  let failSend = true;
  let sendCalls = 0;
  const seqrpc = async (method) => {
    if (method === 'gettransaction') return { confirmations: 2 };
    if (method === 'listtransactions') return [];
    if (method === 'sendtoaddress') {
      sendCalls++;
      if (failSend) throw new Error('temporary Sequentia RPC failure');
      return 'credit-after-limiter';
    }
    throw new Error('unexpected seq rpc ' + method);
  };
  const btcrpc = async (method) => {
    if (method === 'listunspent') return [{ txid: 'cc'.repeat(32), vout: 0, address: 'depo', amount: 0.6, confirmations: 6 }];
    if (method === 'lockunspent') return true;
    if (method === 'listtransactions') return [];
    throw new Error('unexpected btc rpc ' + method);
  };
  const limiter = {
    load: () => { throw new Error('limiter must NOT be invoked again once mint_txid is recorded'); },
  };
  __configureForTest({ state, seqrpc, btcrpc, seq: { sbtc_asset: SBTC, fee_asset: FEE }, btc: {}, limiter });

  // First scan: limiter mint is confirmed, sendtoaddress fails -> mint_txid MUST survive markPending!
  await scanPegins();
  assert.equal(sendCalls, 1);
  assert.equal(doneEntry(key).stage, 'pending');
  assert.equal(doneEntry(key).mint_txid, 'lim-mint-1', 'markPending must never wipe an existing limiter mint_txid');

  // Second scan: sendtoaddress succeeds -> completes without touching limiter.
  failSend = false;
  await scanPegins();
  assert.equal(sendCalls, 2);
  assert.ok(isCompleted(key));
  assert.equal(doneEntry(key).txid, 'credit-after-limiter');
});

test('broadcast peg-out handles mempool eviction safely: reuses ONLY pinned exact inputs, never fresh coin selection, and fails closed if spent or mismatched', async () => {
  const key = doneKey('seq', 'retEvict', 0);
  const state = {
    pegins: {},
    pegouts: { retAddr: { btc_dest: 'tb1qdest', created: 1 } },
    done: { [key]: { stage: 'broadcast', txid: 'evictedRelTx', inputs: [{ txid: 'resInput1', vout: 0 }], at: 1 } },
    next_index: 0,
  };
  let inputSpent = false;
  let broadcasts = 0;
  let lastPsbtArgs = null;
  let decodedVin = [{ txid: 'resInput1', vout: 0 }];
  const walletKnown = new Map();

  const seqrpc = async (method) => {
    if (method === 'listunspent') return [{ txid: 'retEvict', vout: 0, address: 'retAddr', amount: 0.25, asset: SBTC }];
    if (method === 'listlockunspent') return [];
    throw new Error('unexpected seq rpc ' + method);
  };
  const btcrpc = async (method, params) => {
    if (method === 'gettransaction') {
      if (walletKnown.has(params[0])) return { txid: params[0], confirmations: walletKnown.get(params[0]) };
      throw new Error('Invalid or non-wallet transaction id');
    }
    if (method === 'gettxout') return inputSpent ? null : { value: 1.0, confirmations: 10 };
    if (method === 'walletcreatefundedpsbt') {
      lastPsbtArgs = params;
      return { psbt: 'p0' };
    }
    if (method === 'walletprocesspsbt') return { psbt: 'p1' };
    if (method === 'finalizepsbt') return { complete: true, hex: 'CAFE' };
    if (method === 'decoderawtransaction') return { txid: 'rebuiltRelTx', vin: decodedVin };
    if (method === 'sendrawtransaction') {
      broadcasts++;
      inputSpent = true;
      walletKnown.set('rebuiltRelTx', 0);
      return 'rebuiltRelTx';
    }
    throw new Error('unexpected btc rpc ' + method);
  };

  __configureForTest({ state, seqrpc, btcrpc, seq: { sbtc_asset: SBTC, fee_asset: FEE }, btc: { change_addr: 'tb1qchg' } });

  // Subcase A: evictedRelTx is gone AND resInput1:0 is spent by an unknown tx -> fail closed (no double-release).
  inputSpent = true;
  await scanPegouts();
  assert.equal(broadcasts, 0, 'must fail closed when reserve input was spent by unknown tx');
  assert.equal(doneEntry(key).stage, 'broadcast');
  assert.equal(doneEntry(key).txid, 'evictedRelTx');

  // Subcase B: resInput1:0 is unspent, BUT wallet substitutes a fresh unrelated input resInputOTHER:0 -> must refuse & hold for operator!
  inputSpent = false;
  decodedVin = [{ txid: 'resInputOTHER', vout: 0 }];
  await scanPegouts();
  assert.equal(broadcasts, 0, 'must refuse broadcast when replacement inputs differ from pinned original inputs');
  assert.deepEqual(lastPsbtArgs[0], [{ txid: 'resInput1', vout: 0 }], 'passed exact pinned inputs to walletcreatefundedpsbt');
  assert.equal(lastPsbtArgs[3].add_inputs, false, 'forbade adding fresh unrelated inputs');
  assert.equal(lastPsbtArgs[3].replaceable, true);
  assert.ok(doneEntry(key).pinned_blocked, 'blocked for operator attention rather than falling back to unrestricted coin selection');

  // Subcase C: clean evicted broadcast entry whose pinned inputs ARE preserved -> conflict-coupled replacement succeeds once.
  state.done[key] = { stage: 'broadcast', txid: 'evictedRelTx', inputs: [{ txid: 'resInput1', vout: 0 }], at: 1 };
  decodedVin = [{ txid: 'resInput1', vout: 0 }];
  await scanPegouts();
  assert.equal(broadcasts, 1, 'rebuilt and broadcast once using exact pinned input');
  assert.deepEqual(lastPsbtArgs[0], [{ txid: 'resInput1', vout: 0 }]);
  assert.equal(lastPsbtArgs[3].add_inputs, false);
  assert.equal(doneEntry(key).stage, 'broadcast');
  assert.equal(doneEntry(key).txid, 'rebuiltRelTx');

  // Confirm rebuiltRelTx -> transitions to done.
  walletKnown.set('rebuiltRelTx', 1);
  await scanPegouts();
  assert.equal(doneEntry(key).stage, 'done');
  assert.equal(doneEntry(key).txid, 'rebuiltRelTx');
});

// =============================================================================
// 4. Uncredited 1-conf BTC deposit protection & full pending credit reservation
// =============================================================================

test('uncredited 1-conf BTC deposit cannot be spent by a peg-out, and even an already-spent deposit is credited via listtransactions at 6 confs', async () => {
  const state = {
    pegins: {
      depAddr1: { seq_recipient: 'tsqb1user1', created: 1 },
      depAddr2: { seq_recipient: 'tsqb1user2', created: 1 },
    },
    pegouts: { retAddr: { btc_dest: 'tb1qpegoutdest', created: 1 } },
    done: {}, next_index: 0,
  };

  // Bitcoin wallet holds ONLY an uncredited 1-conf deposit (0.5 BTC at depAddr1) + a historically-spent deposit
  // at depAddr2 (0.25 BTC, absent from listunspent, visible only in listtransactions at 2 confs initially).
  const btcUtxos = [
    { txid: 'uncreditedDep', vout: 0, address: 'depAddr1', amount: 0.5, confirmations: 1, locked: false },
  ];
  const btcHistory = [
    { txid: 'uncreditedDep', vout: 0, address: 'depAddr1', category: 'receive', amount: 0.5, confirmations: 1 },
    { txid: 'alreadySpentDep', vout: 1, address: 'depAddr2', category: 'receive', amount: 0.25, confirmations: 2 },
  ];
  const seqSent = [];
  let btcBroadcasts = 0;

  const seqrpc = async (method, params) => {
    if (method === 'listunspent') {
      const [, , addrs] = params;
      if (addrs && addrs.includes('retAddr')) {
        return [{ txid: 'seqRet1', vout: 0, address: 'retAddr', amount: 0.4, asset: SBTC }];
      }
      return [];
    }
    if (method === 'listlockunspent') return [];
    if (method === 'lockunspent') return true;
    if (method === 'getbalance') return 0;
    if (method === 'reissueasset') return { txid: 'mint-' + params[1], vin: 0 };
    if (method === 'sendtoaddress') {
      seqSent.push({ to: params[0], amount: params[1], comment: params[2] });
      return 'seq-credit-' + seqSent.length;
    }
    if (method === 'listtransactions') return [];
    throw new Error('unexpected seq rpc ' + method);
  };

  const btcrpc = async (method, params) => {
    if (method === 'lockunspent') {
      const [unlock, ops] = params;
      if (unlock === true && !ops) { for (const u of btcUtxos) u.locked = false; return true; }
      for (const op of ops || []) {
        const u = btcUtxos.find((x) => x.txid === op.txid && x.vout === op.vout);
        if (u) u.locked = (unlock === false);
      }
      return true;
    }
    if (method === 'listunspent') {
      const [minconf = 1, , addrs] = params;
      return btcUtxos.filter((u) => !u.locked && u.confirmations >= minconf && (!addrs || !addrs.length || addrs.includes(u.address)));
    }
    if (method === 'listtransactions') return btcHistory;
    if (method === 'walletcreatefundedpsbt') {
      // Realistic bitcoind coin selection: can ONLY spend unlocked UTXOs!
      const spendable = btcUtxos.filter((u) => !u.locked);
      if (!spendable.length) throw new Error('walletcreatefundedpsbt: Insufficient funds');
      const picked = spendable[0];
      return { psbt: JSON.stringify({ txid: picked.txid, vout: picked.vout }) };
    }
    if (method === 'walletprocesspsbt') return { psbt: params[0] };
    if (method === 'finalizepsbt') return { complete: true, hex: params[0] };
    if (method === 'decoderawtransaction') {
      const inp = JSON.parse(params[0]);
      return { txid: 'pegoutRel1', vin: [inp] };
    }
    if (method === 'sendrawtransaction') {
      const inp = JSON.parse(params[0]);
      const idx = btcUtxos.findIndex((u) => u.txid === inp.txid && u.vout === inp.vout);
      if (idx >= 0) btcUtxos.splice(idx, 1);
      btcBroadcasts++;
      return 'pegoutRel1';
    }
    if (method === 'gettransaction') {
      if (params[0] === 'pegoutRel1' && btcBroadcasts) return { txid: 'pegoutRel1', confirmations: 0 };
      throw new Error('Invalid or non-wallet transaction id');
    }
    throw new Error('unexpected btc rpc ' + method);
  };

  __configureForTest({
    state, seqrpc, btcrpc,
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: { change_addr: 'tb1qchg', min_conf: 6 },
  });

  // At 1..5 confirmations: scanPegins does not credit yet, AND scanPegouts locks uncreditedDep
  // so walletcreatefundedpsbt CANNOT spend the 1-conf deposit!
  await scanPegins();
  assert.equal(seqSent.length, 0);
  await scanPegouts();
  assert.equal(btcBroadcasts, 0, 'peg-out could NOT spend the uncredited 1-conf deposit');
  assert.equal(btcUtxos.length, 1, '1-conf deposit UTXO survived unspent in bitcoind');
  assert.equal(btcUtxos[0].locked, true, 'uncredited 1-conf deposit is locked on bitcoind');

  // Advance Bitcoin by 5 blocks -> uncreditedDep reaches 6 confs, alreadySpentDep reaches 7 confs!
  btcUtxos[0].confirmations = 6;
  btcHistory[0].confirmations = 6;
  btcHistory[1].confirmations = 7;

  await scanPegins();
  assert.equal(seqSent.length, 2, 'BOTH the locked deposit AND the already-spent deposit were credited at >= 6 confs');
  assert.ok(isCompleted(doneKey('btc', 'uncreditedDep', 0)));
  assert.ok(isCompleted(doneKey('btc', 'alreadySpentDep', 1)));
  assert.equal(btcUtxos[0].locked, false, 'credited deposit unlocked to join spendable reserve');

  // Now scanPegouts CAN spend the credited reserve UTXO cleanly!
  await scanPegouts();
  assert.equal(btcBroadcasts, 1, 'peg-out released once deposit was credited and unlocked');
});

test('full pending credit sats (pre-existing float + mint_atoms) are reserved across K1+K2, without double-subtracting unconfirmed limiter mints', async () => {
  // Part A: K1 needs 0.4 SBTC with 0.1 pre-existing float (mints 0.3 via reissueasset), send fails;
  //         K2 needs 0.4 SBTC -> must reserve K1's full 0.4 (NOT just 0.3 mint_atoms) so K1 succeeds on retry!
  const state = {
    pegins: {
      depK1: { seq_recipient: 'tsqb1k1', created: 1 },
      depK2: { seq_recipient: 'tsqb1k2', created: 1 },
    },
    pegouts: {}, done: {}, next_index: 0,
  };
  let held = 0.1; // 0.1 SBTC free float initially
  let failK1 = true;
  const reissued = [];
  const sent = [];

  const seqrpc = async (method, params) => {
    if (method === 'getbalance') return held;
    if (method === 'reissueasset') {
      const amt = Number(params[1]);
      reissued.push(amt);
      held = Number((held + amt).toFixed(8));
      return { txid: 'reissue-k-' + reissued.length, vin: 0 };
    }
    if (method === 'sendtoaddress') {
      const [rcpt, amt, comment] = params;
      if (rcpt === 'tsqb1k1' && failK1) throw new Error('temporary K1 delivery failure');
      if (held + 1e-9 < Number(amt)) throw new Error('Insufficient funds');
      held = Number((held - Number(amt)).toFixed(8));
      const txid = 'send-k-' + (sent.length + 1);
      sent.push({ txid, category: 'send', comment, address: rcpt, amount: amt });
      return txid;
    }
    if (method === 'listtransactions') return sent.slice().reverse();
    throw new Error('unexpected seq rpc ' + method);
  };
  const deposits = [
    { txid: 'txK1', vout: 0, address: 'depK1', amount: 0.4, confirmations: 6 },
    { txid: 'txK2', vout: 0, address: 'depK2', amount: 0.4, confirmations: 6 },
  ];
  const btcrpc = async (method) => {
    if (method === 'listunspent') return deposits;
    if (method === 'lockunspent') return true;
    if (method === 'listtransactions') return [];
    throw new Error('unexpected btc rpc ' + method);
  };

  __configureForTest({ state, seqrpc, btcrpc, seq: { sbtc_asset: SBTC, fee_asset: FEE }, btc: {} });

  // Scan 1: K1 mints 0.3 (claiming 0.1 float -> wallet holds 0.4) and fails send;
  //         K2 sees 0.4 reserved for K1 -> freeFloat = 0 -> mints full 0.4 and delivers K2, leaving 0.4 for K1!
  await scanPegins();
  assert.deepEqual(reissued, [0.3, 0.4], 'K1 minted 0.3 shortfall; K2 minted full 0.4 without stealing K1 float');
  assert.ok(isCompleted(doneKey('btc', 'txK2', 0)));
  assert.equal(held, 0.4, 'full 0.4 SBTC preserved in wallet for K1');

  // Scan 2: K1 delivery succeeds with zero additional mints!
  failK1 = false;
  await scanPegins();
  assert.deepEqual(reissued, [0.3, 0.4], 'no extra mint needed for K1');
  assert.ok(isCompleted(doneKey('btc', 'txK1', 0)));
  assert.equal(held, 0);

  // Part B: Unconfirmed limiter mint for L1 (0.4 need, 0.1 float -> 0.3 unconfirmed limiter mint)
  //         does NOT double-subtract the unconfirmed 0.3 from a newly arrived 0.2 float when L2 (0.5) runs!
  const keyL1 = doneKey('btc', 'txL1', 0);
  const stateL = {
    pegins: {
      depL1: { seq_recipient: 'tsqb1l1', created: 1 },
      depL2: { seq_recipient: 'tsqb1l2', created: 1 },
    },
    pegouts: {},
    done: {
      [keyL1]: { stage: 'pending', txid: null, sats: '40000000', mint_txid: 'lim-unconf-1', mint_atoms: '30000000', mint_kind: 'limiter', at: 1 },
    },
    next_index: 0,
  };
  let limiterBuiltAtoms = null;
  const limiterStub = {
    load: () => ({ coin: { txid: 'c0', vout: 0 } }),
    reconcile: async (r) => r,
    buildMint: async (_rec, atoms) => { limiterBuiltAtoms = atoms; return { txid: 'lim-l2', hex: '00', next: { minted: '0', elapsed: 0, armed: 0 }, from: { txid: 'c0', vout: 0 } }; },
    advance: () => {},
  };
  __configureForTest({
    state: stateL,
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: {},
    limiter: limiterStub,
    seqrpc: async (method, params) => {
      // Wallet getbalance is 0.3: 0.1 claimed by L1 + 0.2 new free float (excludes L1's unconfirmed 0.3 limiter mint).
      if (method === 'getbalance') return 0.3;
      if (method === 'gettransaction' && params[0] === 'lim-unconf-1') return { confirmations: 0 };
      if (method === 'sendrawtransaction') return 'lim-l2';
      if (method === 'listtransactions') return [];
      throw new Error('unexpected seq rpc ' + method);
    },
    btcrpc: async (method) => {
      if (method === 'listunspent') return [
        { txid: 'txL1', vout: 0, address: 'depL1', amount: 0.4, confirmations: 6 },
        { txid: 'txL2', vout: 0, address: 'depL2', amount: 0.5, confirmations: 6 },
      ];
      if (method === 'lockunspent') return true;
      if (method === 'listtransactions') return [];
      throw new Error('unexpected btc rpc ' + method);
    },
  });
  await scanPegins();
  // L2 needs 0.5; freeFloat = 0.3 (getbalance) - 0.1 (L1's claimed float, NOT 0.4!) = 0.2 -> L2 mints 0.3 (30,000,000 atoms)!
  assert.equal(limiterBuiltAtoms, 30000000, 'reserved only L1 claimed float (0.1) while L1 limiter mint is unconfirmed');
});
