// Finality, Bitcoin block-hash ancestry, private-key descriptor guards, and
// cryptographic HTTP bearer token tests.
//
// Run: node --test test/finality-and-keys.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  scanPegins, depositIsFinal, anchorView, checkCreditedDepositsForReorg,
  resolveBtcMinConf, resolveReleaseMinAnchorDepth, resolveReleaseMinConf,
  descriptorHasPrivateKey, sanitizeDescriptor, assertSafeBtcConfig,
  handleHttpRequest, doneEntry, doneKey, isCompleted, __configureForTest,
} from '../bridge.mjs';
import {
  token as generateSetupToken,
  isStrongToken as setupIsStrongToken,
  hasPrivateKey as setupHasPrivateKey,
  setupReserve,
  buildConfig as setupBuildConfig,
} from '../setup-sbtc.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SBTC = '11'.repeat(32);
const FEE = '22'.repeat(32);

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

// =============================================================================
// 1. Default btc.min_conf = 6 & floor enforcement + peg-in blockhash ancestry
// =============================================================================

test('btc.min_conf defaults to 6 and enforces a 6-confirmation floor unless explicitly in regtest/test mode', () => {
  const exampleCfg = JSON.parse(readFileSync(join(HERE, '..', 'config.example.json'), 'utf8'));
  assert.equal(exampleCfg.btc.min_conf, 6);
  assert.equal(exampleCfg.btc.min_pegout_sats, 10000);

  assert.equal(resolveBtcMinConf(), 6);
  assert.equal(resolveBtcMinConf({}), 6);
  assert.equal(resolveBtcMinConf({ min_conf: 1 }), 6);
  assert.equal(resolveBtcMinConf({ min_conf: 0 }), 6);
  assert.equal(resolveBtcMinConf({ min_conf: -4 }), 6);
  assert.equal(resolveBtcMinConf({ min_conf: 5 }), 6);
  assert.equal(resolveBtcMinConf({ min_conf: 'not-a-number' }), 6);
  assert.equal(resolveBtcMinConf({ min_conf: 12 }), 12);

  // Explicit regtest / test opt-in allows lower confirmation counts down to 1, never 0.
  assert.equal(resolveBtcMinConf({ min_conf: 1, regtest: true }), 1);
  assert.equal(resolveBtcMinConf({ min_conf: 2, network: 'regtest' }), 2);
  assert.equal(resolveBtcMinConf({ min_conf: 3, allow_low_min_conf: true }), 3);
  assert.equal(resolveBtcMinConf({ min_conf: 0, regtest: true }), 1);
});

test('peg-in verifies 6-conf burial AND Bitcoin getblockhash(height) === blockhash ancestry before minting', async () => {
  const state = {
    pegins: { depAddr: { seq_recipient: 'tsqb1recipient', created: 1 } },
    pegouts: {}, done: {}, next_index: 0,
  };
  const chain = {
    tip: 2004,               // deposit at height 2000 -> 5 confirmations initially
    anchorHeight: 2004,
    anchorHash: 'B2004',
    depositBlockHash: 'B2000',
    depositHeight: 2000,
    activeHashAt: (h) => 'B' + h,
    reissued: [],
    sent: [],
  };

  const seqrpc = async (method, params) => {
    if (method === 'getanchorstatus') {
      return { validateanchor: true, anchorstatus: 'ok', anchorheight: chain.anchorHeight, anchorhash: chain.anchorHash };
    }
    if (method === 'getbalance') return 0;
    if (method === 'reissueasset') { chain.reissued.push(params[1]); return { txid: 'mint-1', vin: 0 }; }
    if (method === 'sendtoaddress') { chain.sent.push(params); return 'credit-1'; }
    if (method === 'listtransactions') return [];
    throw new Error('unexpected seq rpc ' + method);
  };

  const btcrpc = async (method, params) => {
    const conf = chain.tip - chain.depositHeight + 1;
    if (method === 'listunspent') {
      return [{ txid: 'btcDep1', vout: 0, address: 'depAddr', amount: 0.25, confirmations: conf }];
    }
    if (method === 'lockunspent') return true;
    if (method === 'listtransactions') return [];
    if (method === 'getblockchaininfo') return { initialblockdownload: false, blocks: chain.tip, headers: chain.tip };
    if (method === 'getwalletinfo') return { scanning: false };
    if (method === 'getblockcount') return chain.tip;
    if (method === 'gettransaction') {
      return { txid: params[0], blockhash: chain.depositBlockHash, confirmations: conf };
    }
    if (method === 'getblockheader') {
      const hash = params[0];
      if (hash === chain.depositBlockHash) {
        const onActive = chain.activeHashAt(chain.depositHeight) === hash;
        return { hash, height: chain.depositHeight, confirmations: onActive ? conf : -1 };
      }
      const h = Number(hash.slice(1));
      const onActive = chain.activeHashAt(h) === hash;
      return { hash, height: h, confirmations: onActive ? chain.tip - h + 1 : -1 };
    }
    if (method === 'getblockhash') {
      return chain.activeHashAt(Number(params[0]));
    }
    throw new Error('unexpected btc rpc ' + method);
  };

  __configureForTest({
    state, seqrpc, btcrpc,
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: {},
    requireAnchor: true,     // uses default BTC_MIN_CONF = 6
  });

  // 1) 5 confirmations (< 6): must NOT mint or credit.
  await scanPegins();
  assert.equal(chain.reissued.length, 0);
  assert.equal(chain.sent.length, 0);

  // 2) Advance tip to 2005 (6 confirmations), BUT orphan B2000 on Bitcoin active chain
  //    so getblockhash(2000) returns 'B2000_WINNING_FORK' !== 'B2000', even if header reported 6 confs.
  chain.tip = 2005;
  chain.anchorHeight = 2005;
  chain.anchorHash = 'B2005';
  chain.activeHashAt = (h) => (h === 2000 ? 'B2000_WINNING_FORK' : 'B' + h);
  // Even if getblockheader returned stale positive confirmations before bitcoind updated wallet state,
  // getblockhash(2000) !== 'B2000' catches the ancestry mismatch.
  const btcrpcStaleHdr = async (method, params) => {
    if (method === 'getblockheader' && params[0] === 'B2000') {
      return { hash: 'B2000', height: 2000, confirmations: 6 };
    }
    return btcrpc(method, params);
  };
  __configureForTest({
    state, seqrpc, btcrpc: btcrpcStaleHdr,
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: {},
    requireAnchor: true,
  });
  const view = await anchorView();
  assert.equal(view.ok, true);
  const verdict = await depositIsFinal(view, { txid: 'btcDep1', confirmations: 6 });
  assert.equal(verdict.ok, false, 'deposit block hash mismatch against getblockhash(height) must fail');
  await scanPegins();
  assert.equal(chain.reissued.length, 0, 'no mint when deposit blockhash is off active Bitcoin chain');
  assert.equal(chain.sent.length, 0);

  // 3) If Sequentia's own anchorHash mismatches Bitcoin's getblockhash(anchorHeight), credit is held.
  chain.activeHashAt = (h) => (h === 2005 ? 'B2005_OTHER' : 'B' + h);
  __configureForTest({
    state, seqrpc, btcrpc,
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: {},
    requireAnchor: true,
  });
  const badAnchorView = await anchorView();
  assert.equal(badAnchorView.ok, false, 'anchor hash mismatch on Bitcoin active chain fails anchorView');
  await scanPegins();
  assert.equal(chain.reissued.length, 0);

  // 4) Restore canonical active chain at 6 confirmations with matching deposit & anchor blockhashes -> credits 1:1.
  chain.activeHashAt = (h) => 'B' + h;
  await scanPegins();
  assert.deepEqual(chain.reissued, [0.25]);
  assert.equal(chain.sent.length, 1);
  assert.ok(isCompleted(doneKey('btc', 'btcDep1', 0)));
});

// =============================================================================
// 2. Private-key guards, /status sanitization, & CSPRNG bearer token
// =============================================================================

const SAMPLE_XPUB_DESC = 'wsh(sortedmulti(2,[a1b2c3d4/48h/1h/0h/2h]tpubDF123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz/*,[e5f6a7b8/48h/1h/0h/2h]tpubDG123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz/*))#c0ffee12';
const SAMPLE_XPRV = 'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi';
const SAMPLE_TPRV = 'tprv8ZgxMBicQKsPd7Uf69XL1XwhmjHopUGep8GuEiJDZmbQz6o58LninorQAfcKZWARbtRtfnLcJ5MQ2AtHcQJCCRUcMRvmDUjyEmNUWwx8UbK';
const SAMPLE_WIF_MAIN_COMP = 'L4rK1yDtCWekvXuE6oXD9jCYfFNV2cWRpVuPLBcCU2z8TrisoyY1';
const SAMPLE_WIF_MAIN_UNCOMP = '5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ';
const SAMPLE_WIF_TEST_COMP = 'cVt4o7BGAig1UXywgGSmARhxMdzP5qvQsxKkSsc1XEkw3tDTQFpy';
const SAMPLE_WIF_TEST_UNCOMP = '92Pg46rUhgTT7romnV7iGW6W1gbGdeezqdbJCzShkCsYNzyyNcc';

test('private-key guards detect and reject xprv, tprv, yprv/zprv/uprv/vprv, and WIF keys while allowing public descriptors', () => {
  assert.equal(descriptorHasPrivateKey(SAMPLE_XPUB_DESC), false);
  assert.equal(descriptorHasPrivateKey('wsh(sortedmulti(2,02' + 'ab'.repeat(32) + ',03' + 'cd'.repeat(32) + '))#12345678'), false);
  assert.equal(descriptorHasPrivateKey('tr(' + 'ef'.repeat(32) + ')#87654321'), false);
  assert.doesNotThrow(() => assertSafeBtcConfig({ multisig_desc: SAMPLE_XPUB_DESC, change_addr: 'tb1qchange' }));

  for (const secret of [
    `wsh(sortedmulti(2,${SAMPLE_XPRV}/*,tpubDF12345/*))#abcd1234`,
    `wsh(sortedmulti(2,[deadbeef/48h/1h/0h/2h]${SAMPLE_TPRV}/*))#abcd1234`,
    'wpkh(zprvAWgYBBk7JR8Gjrh4UJQ2uJdG1r3WNRRfURiABBE3RvMXYSrRJL62XuezvGdPvG6GFBZduosCc1YP5wixPox7zhZLfiUm8aunE96BBa4Kei5/0/*)',
    `wpkh(${SAMPLE_WIF_MAIN_COMP})#11223344`,
    `pkh(${SAMPLE_WIF_MAIN_UNCOMP})`,
    `wpkh(${SAMPLE_WIF_TEST_COMP})#aabbccdd`,
    `pkh(${SAMPLE_WIF_TEST_UNCOMP})`,
  ]) {
    assert.equal(descriptorHasPrivateKey(secret), true, 'must detect secret in ' + secret);
    assert.equal(setupHasPrivateKey(secret), true, 'setup-sbtc guard must detect secret in ' + secret);
    assert.throws(() => assertSafeBtcConfig({ multisig_desc: secret }), /private key material/);
    const clean = sanitizeDescriptor(secret);
    assert.equal(descriptorHasPrivateKey(clean), false, 'sanitized descriptor must contain zero private keys');
    assert.ok(!clean.includes(SAMPLE_XPRV) && !clean.includes(SAMPLE_TPRV));
    assert.ok(!clean.includes(SAMPLE_WIF_MAIN_COMP) && !clean.includes(SAMPLE_WIF_TEST_COMP));
    assert.ok(!/#[0-9a-z]{8}$/i.test(clean), 'private-descriptor checksum must also be stripped');
  }
});

test('GET /status strips private key material from reserve_custody and enforces bearer auth', async () => {
  const dirtyDesc = `wsh(sortedmulti(2,[11223344/48h/1h/0h/2h]${SAMPLE_TPRV}/*,${SAMPLE_WIF_TEST_COMP}))#deadbeef`;
  __configureForTest({
    state: { pegins: {}, pegouts: {}, done: {}, next_index: 0 },
    seqrpc: async (m) => (m === 'getbalance' ? 1.25 : {}),
    btcrpc: async (m) => (m === 'getbalances' ? { mine: { trusted: 1.25 } } : []),
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: { multisig_desc: dirtyDesc },
    http: { token: 'secret-bearer-token-value' },
  });

  await withServer(async (base) => {
    const unauth = await fetch(base + '/status');
    assert.equal(unauth.status, 401);

    const wrongLen = await fetch(base + '/status', { headers: { authorization: 'Bearer short' } });
    assert.equal(wrongLen.status, 401);

    const wrongTok = await fetch(base + '/status', { headers: { authorization: 'Bearer secret-bearer-token-valuf' } });
    assert.equal(wrongTok.status, 401);

    const res = await fetch(base + '/status', { headers: { authorization: 'Bearer secret-bearer-token-value' } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.bridge_sbtc_balance, 1.25);
    assert.ok(!body.reserve_custody.includes(SAMPLE_TPRV), 'tprv stripped from /status');
    assert.ok(!body.reserve_custody.includes(SAMPLE_WIF_TEST_COMP), 'WIF stripped from /status');
    assert.ok(!body.reserve_custody.endsWith('#deadbeef'), 'private checksum stripped from /status');
    assert.equal(descriptorHasPrivateKey(body.reserve_custody), false);
  });
});

test('setup-sbtc token() uses crypto.randomBytes(32) hex and zero Math.random', () => {
  const setupSrc = readFileSync(join(HERE, '..', 'setup-sbtc.mjs'), 'utf8');
  assert.ok(!setupSrc.includes('Math.random'), 'setup-sbtc.mjs must not use Math.random');
  assert.ok(setupSrc.includes('randomBytes(32)'), 'setup-sbtc.mjs must use crypto.randomBytes(32)');

  const t1 = generateSetupToken();
  const t2 = generateSetupToken();
  assert.match(t1, /^[0-9a-f]{64}$/);
  assert.match(t2, /^[0-9a-f]{64}$/);
  assert.notEqual(t1, t2);
});

test('release_min_conf validation rejects NaN/non-positive/non-integer values, and setup-sbtc preserves optional config keys while rotating weak tokens', () => {
  assert.equal(resolveReleaseMinConf({}), 1);
  assert.equal(resolveReleaseMinConf({ release_min_conf: 3 }), 3);
  for (const bad of [0, -1, 1.5, NaN, Infinity, 'abc', '']) {
    assert.throws(() => resolveReleaseMinConf({ release_min_conf: bad }), /release_min_conf/);
    assert.throws(() => assertSafeBtcConfig({ multisig_desc: SAMPLE_XPUB_DESC, release_min_conf: bad }), /release_min_conf/);
  }

  // setup-sbtc buildConfig preserves seq.mint_limiter, require_anchor, release_min_conf, regtest flags,
  // and rotates weak legacy 48-hex or placeholder tokens with a warning.
  const warnings = [];
  const existing = {
    custom_top: 'keep-me',
    seq: {
      fee_asset: FEE,
      min_conf: 2,
      require_confidential: true,
      mint_limiter: { tool: '/bin/mint-limiter', operator_mnemonic_file: 'op.words', record: 'limiter.json' },
    },
    btc: {
      min_conf: 2,
      regtest: true,
      require_anchor: false,
      release_min_conf: 2,
      fee_sat_vb: 5,
    },
    http: {
      host: '127.0.0.1',
      port: 9988,
      token: 'abcdef0123456789abcdef0123456789abcdef0123456789', // legacy 48-hex Math.random token -> must rotate!
    },
    poll_ms: 5000,
  };
  const built = setupBuildConfig(existing, { multisig_desc: SAMPLE_XPUB_DESC, change_addr: 'tb1qchg' }, SBTC, (m) => warnings.push(m));
  assert.equal(built.custom_top, 'keep-me');
  assert.deepEqual(built.seq.mint_limiter, existing.seq.mint_limiter, 'preserved seq.mint_limiter');
  assert.equal(built.seq.require_confidential, true);
  assert.equal(built.btc.regtest, true);
  assert.equal(built.btc.min_conf, 2, 'preserved regtest min_conf = 2');
  assert.equal(built.btc.require_anchor, false, 'preserved btc.require_anchor');
  assert.equal(built.btc.release_min_conf, 2, 'preserved btc.release_min_conf');
  assert.equal(built.btc.fee_sat_vb, 5);
  assert.equal(warnings.length, 1, 'warned when rotating weak 48-hex token');
  assert.match(built.http.token, /^[0-9a-f]{64}$/, 'rotated weak token to 64-hex CSPRNG token');
  assert.equal(setupIsStrongToken(built.http.token), true);
  assert.equal(setupIsStrongToken('SET_A_BEARER_TOKEN'), false);

  // Re-running again preserves the strong 64-hex token without warnings.
  const warnings2 = [];
  const built2 = setupBuildConfig(built, { multisig_desc: SAMPLE_XPUB_DESC, change_addr: 'tb1qchg' }, SBTC, (m) => warnings2.push(m));
  assert.equal(warnings2.length, 0);
  assert.equal(built2.http.token, built.http.token);
});

// =============================================================================
// 3. setup-sbtc.mjs private descriptor import & zero key printing
// =============================================================================

test('setupReserve imports private xprv descriptors with returned checksums while persisting only public xpub descriptor and logging zero keys', async () => {
  const xprvs = [
    'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi',
    'xprv9uHRZZhk6KAJC1avXpDAp4MDc3sQKNxDiPvvkX8Br5ngLNv1TxvUxt4cV1rGL5hj6KCesnDYUhd7oWgT11eZG7XnxHrnYeSvkzY7d2bhkJ7',
    'xprv9wTYmMFdV23N2TdNG573QoEsfRrWKQgWeibmLntzniatZvR9BmLnvSxqu53Kw1UmYPxLgboyZQaXwTCg8MSY3H2EU4pWcQDnRnrVA1xe8fs',
  ];
  const xpubs = [
    'xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8',
    'xpub68Gmy5EdvgibQVfPdqkBBCHxA5htiqg55crXYuXoQRKfDBFA1WEjWgP6LHhwBZeNK1VTsfTFUHCdrfp1bgwQ9xv5ski8PX9rL2dZXvgGDnw',
    'xpub6ASuArnXKPbfEwhqN6e3mwBcDTgzisQN1wXN9BJcM47sSikHjJf3UFHKkNAWbWMiGj7Wf5uMash7SyYq527Hqck2AxYysAA7xmALppuCkwQ',
  ];
  const fps = ['11111111', '22222222', '33333333'];
  const toPublic = (s) => xprvs.reduce((acc, k, idx) => acc.replaceAll(k, xpubs[idx]), s);

  const importedCalls = [];
  const logs = [];
  const btcRpc = async (method, params, wallet) => {
    if (method === 'listwallets') return [];
    if (method === 'loadwallet') throw new Error('not created');
    if (method === 'createwallet') return { name: params[0] };
    if (method === 'listdescriptors') {
      const idx = Number(wallet.slice(-1)) - 1;
      return {
        descriptors: [
          { desc: `wpkh([${fps[idx]}/84h/1h/0h]${xprvs[idx]}/0/*)#aaaa111${idx}` },
          { desc: `wpkh([${fps[idx]}/84h/1h/0h]${xprvs[idx]}/1/*)#bbbb111${idx}` },
        ],
      };
    }
    if (method === 'getdescriptorinfo') {
      const raw = params[0];
      const isInternal = raw.includes('/1/*');
      const privChk = isInternal ? 'intchk22' : 'extchk11';
      const pubChk = isInternal ? 'pubchk22' : 'pubchk11';
      return {
        descriptor: `${toPublic(raw)}#${pubChk}`,
        checksum: privChk,
      };
    }
    if (method === 'importdescriptors') {
      importedCalls.push({ wallet, requests: params[0] });
      return params[0].map(() => ({ success: true }));
    }
    if (method === 'getnewaddress') return 'tb1qreservechange000000000000000000000';
    throw new Error('unexpected btc rpc ' + method);
  };

  const res = await setupReserve(null, {
    btcRpc,
    wallet: 'sbtc-reserve',
    logFn: (...args) => logs.push(args.join(' ')),
  });

  // Returned descriptor for config.json must be strictly public (xpub) with zero private keys.
  assert.equal(setupHasPrivateKey(res.multisig_desc), false, 'config multisig_desc must be public');
  assert.ok(res.multisig_desc.endsWith('#pubchk11'));
  for (const pub of xpubs) assert.ok(res.multisig_desc.includes(pub));
  for (const prv of xprvs) assert.ok(!res.multisig_desc.includes(prv));
  assert.equal(res.change_addr, 'tb1qreservechange000000000000000000000');

  // importdescriptors payload must preserve ALL THREE xprv branches + returned private checksums.
  assert.equal(importedCalls.length, 1);
  assert.equal(importedCalls[0].wallet, 'sbtc-reserve');
  const [extReq, intReq] = importedCalls[0].requests;
  assert.equal(extReq.internal, false);
  assert.equal(intReq.internal, true);
  assert.equal(setupHasPrivateKey(extReq.desc), true, 'external import descriptor must keep xprv');
  assert.equal(setupHasPrivateKey(intReq.desc), true, 'internal import descriptor must keep xprv');
  assert.ok(extReq.desc.endsWith('#extchk11'), 'external import descriptor must append returned checksum');
  assert.ok(intReq.desc.endsWith('#intchk22'), 'internal import descriptor must append returned checksum');
  assert.notEqual(extReq.desc, res.multisig_desc, 'must not import stripped public descriptor');
  for (let i = 0; i < 3; i++) {
    assert.ok(extReq.desc.includes(`[${fps[i]}/84h/1h/0h]${xprvs[i]}/*`), `external branch ${i} preserves xprv/*`);
    assert.ok(intReq.desc.includes(`[${fps[i]}/84h/1h/0h]${xprvs[i]}/1/*`), `internal branch ${i} preserves xprv/1/*`);
  }

  // Zero private key material may ever appear in setup logs.
  const allLogs = logs.join('\n');
  assert.equal(setupHasPrivateKey(allLogs), false, 'logs must contain zero private key material');
  for (const prv of xprvs) assert.ok(!allLogs.includes(prv));
});

test('setupReserve never leaks private keys in parse or import errors and validates checksums', async () => {
  const secretDesc = `wpkh(${SAMPLE_XPRV}/0/*)#abcd1234`; // missing [origin] brackets -> triggers parse error
  const badParseRpc = async (method) => {
    if (method === 'listwallets') return ['sbtc-reserve', 'sbtc-reserve-op1'];
    if (method === 'listdescriptors') return { descriptors: [{ desc: secretDesc }] };
    throw new Error('unexpected ' + method);
  };
  await assert.rejects(
    () => setupReserve(null, { btcRpc: badParseRpc, logFn: () => {} }),
    (e) => {
      assert.match(e.message, /could not parse key/);
      assert.equal(setupHasPrivateKey(e.message), false, 'parse error must not leak xprv');
      assert.ok(!e.message.includes(SAMPLE_XPRV));
      return true;
    }
  );

  // Missing checksum from getdescriptorinfo must fail closed.
  const badChecksumRpc = async (method, params, wallet) => {
    if (method === 'listwallets') return ['sbtc-reserve', 'sbtc-reserve-op1', 'sbtc-reserve-op2', 'sbtc-reserve-op3'];
    if (method === 'listdescriptors') {
      return { descriptors: [{ desc: `wpkh([11223344/84h/1h/0h]${SAMPLE_XPRV}/0/*)#abcd1234` }] };
    }
    if (method === 'getdescriptorinfo') {
      return { descriptor: SAMPLE_XPUB_DESC, checksum: '' };
    }
    throw new Error('unexpected ' + method + ' ' + wallet);
  };
  await assert.rejects(
    () => setupReserve(null, { btcRpc: badChecksumRpc, logFn: () => {} }),
    /invalid checksum/
  );

  // Even if btcRpc itself echoes a private key in an error message, setupReserve redacts it.
  const leakyRpc = async (method) => {
    if (method === 'listwallets') return ['sbtc-reserve', 'sbtc-reserve-op1', 'sbtc-reserve-op2', 'sbtc-reserve-op3'];
    if (method === 'listdescriptors') {
      return { descriptors: [{ desc: `wpkh([11223344/84h/1h/0h]${SAMPLE_XPRV}/0/*)#abcd1234` }] };
    }
    if (method === 'getdescriptorinfo') {
      throw new Error(`getdescriptorinfo rejected ${SAMPLE_XPRV} and ${SAMPLE_WIF_TEST_COMP}`);
    }
    throw new Error('unexpected ' + method);
  };
  await assert.rejects(
    () => setupReserve(null, { btcRpc: leakyRpc, logFn: () => {} }),
    (e) => {
      assert.equal(setupHasPrivateKey(e.message), false, 'setupReserve must redact private keys from RPC errors');
      assert.ok(!e.message.includes(SAMPLE_XPRV));
      assert.ok(!e.message.includes(SAMPLE_WIF_TEST_COMP));
      assert.ok(e.message.includes('[REDACTED]'));
      return true;
    }
  );
});

// =============================================================================
// 4. Separate reserve-release anchor depth validation (btc.release_min_anchor_depth)
// =============================================================================

test('btc.release_min_anchor_depth defaults safely >= btc.min_conf / 6 and validates strictly', () => {
  const exampleCfg = JSON.parse(readFileSync(join(HERE, '..', 'config.example.json'), 'utf8'));
  assert.equal(exampleCfg.btc.release_min_anchor_depth, 12);
  assert.ok(exampleCfg.btc.release_min_anchor_depth >= exampleCfg.btc.min_conf);

  assert.equal(resolveReleaseMinAnchorDepth(), 6);
  assert.equal(resolveReleaseMinAnchorDepth({}), 6);
  assert.equal(resolveReleaseMinAnchorDepth({ min_conf: 8 }), 8);
  assert.equal(resolveReleaseMinAnchorDepth({ min_conf: 6, release_min_anchor_depth: 12 }), 12);
  assert.equal(resolveReleaseMinAnchorDepth({ min_conf: 6, release_min_anchor_depth: 3 }), 6);
  assert.equal(resolveReleaseMinAnchorDepth({ min_conf: 10, release_min_anchor_depth: 8 }), 10);
  assert.equal(resolveReleaseMinAnchorDepth({ min_conf: 1, regtest: true, release_min_anchor_depth: 4 }), 4);
  assert.equal(resolveReleaseMinAnchorDepth({ min_conf: 2, regtest: true, release_min_anchor_depth: 1 }), 2);

  for (const bad of [0, -1, 1.5, NaN, Infinity, true, false, '', 'abc']) {
    assert.throws(() => resolveReleaseMinAnchorDepth({ release_min_anchor_depth: bad }), /release_min_anchor_depth/);
    assert.throws(() => assertSafeBtcConfig({ multisig_desc: SAMPLE_XPUB_DESC, release_min_anchor_depth: bad }), /release_min_anchor_depth/);
    assert.throws(
      () => setupBuildConfig({ btc: { release_min_anchor_depth: bad } }, { multisig_desc: SAMPLE_XPUB_DESC, change_addr: 'tb1qchg' }, SBTC, () => {}),
      /release_min_anchor_depth/
    );
  }

  const fresh = setupBuildConfig(null, { multisig_desc: SAMPLE_XPUB_DESC, change_addr: 'tb1qchg' }, SBTC, () => {});
  assert.equal(fresh.btc.min_conf, 6);
  assert.equal(fresh.btc.release_min_anchor_depth, 12);
});

// =============================================================================
// 5. Credited-deposit reorg detection & critical/halt alarm
// =============================================================================

async function captureConsoleError(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...args) => { lines.push(args.join(' ')); };
  try { return { result: await fn(), lines }; }
  finally { console.error = orig; }
}

test('credited-deposit reorg detection logs a CRITICAL ALARM, halts all further peg-in minting/crediting, and surfaces on /status', async () => {
  for (const scenario of ['conflicted', 'missing', 'orphaned_block']) {
    const state = {
      pegins: {
        depAddr1: { seq_recipient: 'tsqb1alice', created: 1 },
        depAddr2: { seq_recipient: 'tsqb1bob', created: 2 },
      },
      pegouts: {},
      done: {},
      next_index: 0,
    };
    const chain = {
      tip: 3005,
      anchorHeight: 3005,
      anchorHash: 'B3005',
      deposits: [
        { txid: 'dep1', vout: 0, address: 'depAddr1', amount: 0.5, height: 3000, blockhash: 'B3000', conflicted: false, missing: false },
      ],
      activeHashAt: (h) => 'B' + h,
      reissued: [],
      sent: [],
    };

    const seqrpc = async (method, params) => {
      if (method === 'getanchorstatus') {
        return { validateanchor: true, anchorstatus: 'ok', anchorheight: chain.anchorHeight, anchorhash: chain.anchorHash };
      }
      if (method === 'getbalance') return 0;
      if (method === 'reissueasset') { chain.reissued.push(params[1]); return { txid: 'mint-' + chain.reissued.length, vin: 0 }; }
      if (method === 'sendtoaddress') { chain.sent.push(params); return 'credit-' + chain.sent.length; }
      if (method === 'listtransactions') return [];
      throw new Error('unexpected seq rpc ' + method);
    };

    const btcrpc = async (method, params) => {
      if (method === 'getbalances') return { mine: { trusted: 0.5 } };
      if (method === 'listunspent') {
        return chain.deposits
          .filter((d) => !d.conflicted && !d.missing)
          .map((d) => ({ txid: d.txid, vout: d.vout, address: d.address, amount: d.amount, confirmations: chain.tip - d.height + 1 }));
      }
      if (method === 'lockunspent') return true;
      if (method === 'listtransactions') return [];
      if (method === 'listreceivedbyaddress') {
        const addr = params[3];
        const txids = chain.deposits.filter((d) => d.address === addr).map((d) => d.txid);
        return [{ address: addr, txids }];
      }
      if (method === 'getblockchaininfo') return { initialblockdownload: false, blocks: chain.tip, headers: chain.tip };
      if (method === 'getwalletinfo') return { scanning: false };
      if (method === 'getblockcount') return chain.tip;
      if (method === 'gettransaction') {
        const d = chain.deposits.find((x) => x.txid === params[0]);
        if (!d || d.missing) throw new Error('Invalid or non-wallet transaction id');
        const details = [{ address: d.address, category: 'receive', amount: d.amount, vout: d.vout }];
        if (d.conflicted) return { txid: d.txid, confirmations: -1, details };
        const conf = chain.tip - d.height + 1;
        return { txid: d.txid, blockhash: d.blockhash, confirmations: conf, details };
      }
      if (method === 'getblockheader') {
        const hash = params[0];
        const h = Number(hash.slice(1));
        const onActive = chain.activeHashAt(h) === hash;
        return { hash, height: h, confirmations: onActive ? chain.tip - h + 1 : -1 };
      }
      if (method === 'getblockhash') return chain.activeHashAt(Number(params[0]));
      throw new Error('unexpected btc rpc ' + method);
    };

    __configureForTest({
      state, seqrpc, btcrpc,
      seq: { sbtc_asset: SBTC, fee_asset: FEE },
      btc: { multisig_desc: SAMPLE_XPUB_DESC },
      requireAnchor: true,
    });

    // Step 1: dep1 credits cleanly at 6 confirmations and records its Bitcoin blockhash/height.
    await scanPegins();
    assert.equal(chain.reissued.length, 1);
    assert.equal(chain.sent.length, 1);
    const done1 = doneEntry(doneKey('btc', 'dep1', 0));
    assert.equal(done1.stage, 'done');
    assert.equal(done1.deposit_blockhash, 'B3000');
    assert.equal(done1.deposit_height, 3000);

    // Step 2: dep1 is reorged away according to the scenario, AND a new 6-conf dep2 arrives.
    if (scenario === 'conflicted') chain.deposits[0].conflicted = true;
    if (scenario === 'missing') chain.deposits[0].missing = true;
    if (scenario === 'orphaned_block') {
      chain.activeHashAt = (h) => (h === 3000 ? 'B3000_NEW_FORK' : 'B' + h);
    }
    chain.tip = 3010;
    chain.anchorHeight = 3010;
    chain.anchorHash = 'B3010';
    chain.deposits.push({ txid: 'dep2', vout: 0, address: 'depAddr2', amount: 0.25, height: 3005, blockhash: 'B3005', conflicted: false, missing: false });

    const { lines } = await captureConsoleError(() => scanPegins());
    assert.ok(
      lines.some((l) => l.includes('CRITICAL ALARM [MINT HALT]') && l.includes('btc:dep1:0')),
      `${scenario}: must log CRITICAL ALARM [MINT HALT] mentioning btc:dep1:0`
    );
    assert.ok(state.mint_halt, `${scenario}: must persist STATE.mint_halt`);
    assert.equal(state.mint_halt.key, 'btc:dep1:0');
    assert.equal(state.mint_halt.credit_txid, 'credit-1');
    assert.equal(chain.reissued.length, 1, `${scenario}: dep2 must NOT mint after halt`);
    assert.equal(chain.sent.length, 1, `${scenario}: dep2 must NOT credit after halt`);

    // Step 3: Subsequent scanPegins stays halted and logs the alarm again without minting dep2.
    const { lines: lines2 } = await captureConsoleError(() => scanPegins());
    assert.ok(lines2.some((l) => l.includes('CRITICAL ALARM [MINT HALT]')));
    assert.equal(chain.reissued.length, 1);
    assert.equal(chain.sent.length, 1);

    // Step 4: GET /status surfaces mint_halted = true, POST /pegin returns 503, and GET /pegin/<addr> reports mint_halted = true.
    await withServer(async (base) => {
      const res = await fetch(base + '/status');
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.mint_halted, true);
      assert.equal(body.mint_halt.key, 'btc:dep1:0');

      const postRes = await fetch(base + '/pegin', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ seq_recipient: 'tsqb1newuser' }),
      });
      assert.equal(postRes.status, 503, `${scenario}: POST /pegin must return 503 while halted`);
      const postBody = await postRes.json();
      assert.equal(postBody.ok, false);
      assert.equal(postBody.mint_halted, true);

      const getRes = await fetch(base + '/pegin/' + 'depAddr1'.padEnd(24, '0'));
      assert.equal(getRes.status, 404);
      const stPegin = await (async () => {
        const addr = 'tb1qdepaddr1000000000000000000';
        state.pegins[addr] = { seq_recipient: 'tsqb1alice', created: 1 };
        const r = await fetch(base + '/pegin/' + addr);
        assert.equal(r.status, 200);
        return r.json();
      })();
      assert.equal(stPegin.mint_halted, true, `${scenario}: GET /pegin/<addr> must report mint_halted = true`);
    });
  }
});

test('credited-deposit reorg check does not swallow unexpected Bitcoin RPC errors and fails closed', async () => {
  const state = {
    pegins: { depAddr2: { seq_recipient: 'tsqb1bob', created: 1 } },
    pegouts: {},
    done: { 'btc:dep1:0': { stage: 'done', txid: 'credit-1', deposit_blockhash: 'B3000', deposit_height: 3000, at: 1 } },
    next_index: 0,
  };
  let minted = 0;
  const seqrpc = async (method) => {
    if (method === 'reissueasset') { minted++; return { txid: 'm1' }; }
    throw new Error('unexpected seq rpc ' + method);
  };
  const btcrpc = async (method) => {
    if (method === 'getblockchaininfo') return { initialblockdownload: false, blocks: 3010, headers: 3010 };
    if (method === 'getwalletinfo') return { scanning: false };
    if (method === 'gettransaction') throw new Error('bitcoind connection refused');
    throw new Error('unexpected btc rpc ' + method);
  };
  __configureForTest({
    state, seqrpc, btcrpc,
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: { multisig_desc: SAMPLE_XPUB_DESC },
    verifyCreditedDeposits: true,
  });

  const { lines } = await captureConsoleError(async () => {
    await assert.rejects(() => checkCreditedDepositsForReorg(), /bitcoind connection refused/);
    await assert.rejects(() => scanPegins(), /bitcoind connection refused/);
  });
  assert.ok(lines.some((l) => l.includes('CRITICAL: failed to verify credited deposit') && l.includes('bitcoind connection refused')));
  assert.equal(minted, 0, 'must fail closed without minting when Bitcoin RPC fails');
  assert.equal(state.mint_halt, undefined, 'transient RPC outage must fail closed without falsely recording a reorg halt');
});

test('reorg check deduplicates multi-output deposits by unique txid and marks >= 100-conf deposits reorg_final (0 future gettransaction calls)', async () => {
  let saves = 0;
  const state = {
    pegins: {},
    pegouts: {},
    done: {
      'btc:multiTx:0': { stage: 'done', txid: 'c0', deposit_blockhash: 'B5000', deposit_height: 5000, at: 1 },
      'btc:multiTx:1': { stage: 'done', txid: 'c1', deposit_blockhash: 'B5000', deposit_height: 5000, at: 1 },
      'btc:multiTx:2': { stage: 'done', txid: 'c2', deposit_blockhash: 'B5000', deposit_height: 5000, at: 1 },
    },
    next_index: 0,
  };
  let tip = 5020; // 21 confirmations (< 100)
  const calls = { gettransaction: 0, getblockchaininfo: 0 };
  const btcrpc = async (method, params) => {
    if (method === 'getblockchaininfo') { calls.getblockchaininfo++; return { initialblockdownload: false, blocks: tip, headers: tip }; }
    if (method === 'getwalletinfo') return { scanning: false };
    if (method === 'gettransaction') {
      calls.gettransaction++;
      return { txid: params[0], blockhash: 'B5000', confirmations: tip - 5000 + 1 };
    }
    if (method === 'getblockheader') return { hash: 'B5000', height: 5000, confirmations: tip - 5000 + 1 };
    if (method === 'getblockhash') return 'B' + params[0];
    throw new Error('unexpected btc rpc ' + method);
  };
  __configureForTest({
    state, btcrpc,
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: { multisig_desc: SAMPLE_XPUB_DESC },
    saveState: () => { saves++; },
    verifyCreditedDeposits: true,
  });

  // Tick 1 at 21 confs: 3 outputs sharing one txid -> ONLY 1 gettransaction call, not yet reorg_final.
  const r1 = await checkCreditedDepositsForReorg();
  assert.equal(r1.ok, true);
  assert.equal(calls.gettransaction, 1, '3 outputs of one txid must make only 1 gettransaction call');
  assert.equal(state.done['btc:multiTx:0'].reorg_final, undefined);

  // Tick 2 at 100 confs (tip 5099): verified active -> all 3 outputs marked reorg_final = true (1 gettransaction call).
  tip = 5099;
  const r2 = await checkCreditedDepositsForReorg();
  assert.equal(r2.ok, true);
  assert.equal(calls.gettransaction, 2, '1 gettransaction call on tick reaching 100 confs');
  assert.equal(state.done['btc:multiTx:0'].reorg_final, true);
  assert.equal(state.done['btc:multiTx:1'].reorg_final, true);
  assert.equal(state.done['btc:multiTx:2'].reorg_final, true);
  assert.equal(saves, 1, 'persisted reorg_final once');

  // Tick 3: all deposits are reorg_final -> 0 gettransaction calls and 0 getblockchaininfo calls!
  calls.gettransaction = 0;
  calls.getblockchaininfo = 0;
  const r3 = await checkCreditedDepositsForReorg();
  assert.equal(r3.ok, true);
  assert.equal(r3.checked, 0);
  assert.equal(calls.gettransaction, 0, '0 gettransaction calls once reorg_final');
  assert.equal(calls.getblockchaininfo, 0, '0 getblockchaininfo calls when nothing unchecked');
});

test('IBD, node reindex (blocks < deposit_height), or wallet rescan pauses minting without persisting permanent mint_halt; synced conflict DOES halt', async () => {
  const newDep = { txid: 'freshDep', vout: 0, address: 'depAddr2', amount: 0.2, confirmations: 6 };
  const runPauseCase = async (chainInfo, walletInfo, expectedReasonRe) => {
    const state = {
      pegins: { depAddr2: { seq_recipient: 'tsqb1bob', created: 2 } },
      pegouts: {},
      done: { 'btc:oldDep:0': { stage: 'done', txid: 'c-old', deposit_blockhash: 'B4000', deposit_height: 4000, at: 1 } },
      next_index: 0,
    };
    let minted = 0;
    const seqrpc = async (method) => {
      if (method === 'reissueasset') { minted++; return { txid: 'bad-mint' }; }
      throw new Error('unexpected seq rpc ' + method);
    };
    const btcrpc = async (method) => {
      if (method === 'getblockchaininfo') return chainInfo;
      if (method === 'getwalletinfo') return walletInfo;
      if (method === 'listunspent') return [newDep];
      if (method === 'lockunspent') return true;
      if (method === 'listtransactions') return [];
      throw new Error('unexpected btc rpc ' + method);
    };
    __configureForTest({
      state, seqrpc, btcrpc,
      seq: { sbtc_asset: SBTC, fee_asset: FEE },
      btc: { multisig_desc: SAMPLE_XPUB_DESC },
      verifyCreditedDeposits: true,
    });
    const { result, lines } = await captureConsoleError(() => checkCreditedDepositsForReorg());
    assert.equal(result.ok, false);
    assert.equal(result.halted, false);
    assert.equal(result.paused, true);
    assert.match(result.reason, expectedReasonRe);
    assert.equal(state.mint_halt, undefined, 'must NOT persist permanent mint_halt during sync/reindex/rescan');
    assert.ok(lines.some((l) => l.includes('WARNING:')));
    await captureConsoleError(() => scanPegins());
    assert.equal(minted, 0, 'must pause minting during tick');
    assert.equal(state.mint_halt, undefined);
  };

  await runPauseCase({ initialblockdownload: true, blocks: 4010, headers: 4010 }, { scanning: false }, /initial block download/i);
  await runPauseCase({ initialblockdownload: false, blocks: 3500, headers: 3500 }, { scanning: false }, /below credited deposit height 4000/i);
  await runPauseCase({ initialblockdownload: false, blocks: 3999, headers: 4010 }, { scanning: false }, /syncing/i);
  await runPauseCase({ initialblockdownload: false, blocks: 4010, headers: 4010 }, { scanning: { duration: 12, progress: 0.5 } }, /rescanning/i);

  // Synced, non-rescanning node with confirmations < 0 DOES persist permanent mint_halt.
  const stateSynced = {
    pegins: { depAddr2: { seq_recipient: 'tsqb1bob', created: 2 } },
    pegouts: {},
    done: { 'btc:oldDep:0': { stage: 'done', txid: 'c-old', deposit_blockhash: 'B4000', deposit_height: 4000, at: 1 } },
    next_index: 0,
  };
  const btcrpcSynced = async (method) => {
    if (method === 'getblockchaininfo') return { initialblockdownload: false, blocks: 4010, headers: 4010 };
    if (method === 'getwalletinfo') return { scanning: false };
    if (method === 'gettransaction') return { txid: 'oldDep', confirmations: -1 };
    throw new Error('unexpected btc rpc ' + method);
  };
  __configureForTest({
    state: stateSynced, btcrpc: btcrpcSynced,
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: { multisig_desc: SAMPLE_XPUB_DESC },
    verifyCreditedDeposits: true,
  });
  const { result: syncedRes, lines: syncedLines } = await captureConsoleError(() => checkCreditedDepositsForReorg());
  assert.equal(syncedRes.ok, false);
  assert.equal(syncedRes.halted, true);
  assert.ok(stateSynced.mint_halt, 'synced conflict must persist STATE.mint_halt');
  assert.ok(syncedLines.some((l) => l.includes('CRITICAL ALARM [MINT HALT]')));
});

test('re-mined credited deposit updates deposit_blockhash and deposit_height after warning once', async () => {
  const state = {
    pegins: {},
    pegouts: {},
    done: { 'btc:depReorg:0': { stage: 'done', txid: 'c-1', deposit_blockhash: 'B6000_OLD', deposit_height: 6000, at: 1 } },
    next_index: 0,
  };
  const btcrpc = async (method, params) => {
    if (method === 'getblockchaininfo') return { initialblockdownload: false, blocks: 6010, headers: 6010 };
    if (method === 'getwalletinfo') return { scanning: false };
    if (method === 'gettransaction') return { txid: 'depReorg', blockhash: 'B6001_NEW', confirmations: 10 };
    if (method === 'getblockheader') return { hash: 'B6001_NEW', height: 6001, confirmations: 10 };
    if (method === 'getblockhash') return params[0] === 6001 ? 'B6001_NEW' : 'B' + params[0];
    throw new Error('unexpected btc rpc ' + method);
  };
  __configureForTest({
    state, btcrpc,
    seq: { sbtc_asset: SBTC, fee_asset: FEE },
    btc: { multisig_desc: SAMPLE_XPUB_DESC },
    verifyCreditedDeposits: true,
  });

  // Tick 1: logs warning once and updates stored blockhash/height without halting.
  const { result: r1, lines: l1 } = await captureConsoleError(() => checkCreditedDepositsForReorg());
  assert.equal(r1.ok, true);
  assert.equal(state.mint_halt, undefined);
  assert.equal(l1.filter((l) => l.includes('re-mined after Bitcoin reorganization')).length, 1);
  assert.equal(state.done['btc:depReorg:0'].deposit_blockhash, 'B6001_NEW');
  assert.equal(state.done['btc:depReorg:0'].deposit_height, 6001);

  // Tick 2: no repeat warning spam!
  const { result: r2, lines: l2 } = await captureConsoleError(() => checkCreditedDepositsForReorg());
  assert.equal(r2.ok, true);
  assert.equal(l2.length, 0, 'updated blockhash prevents repeat warning spam on subsequent ticks');
});
