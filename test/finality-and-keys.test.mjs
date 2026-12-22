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
  scanPegins, depositIsFinal, anchorView,
  resolveBtcMinConf, resolveReleaseMinConf, descriptorHasPrivateKey, sanitizeDescriptor, assertSafeBtcConfig,
  handleHttpRequest, doneEntry, doneKey, isCompleted, __configureForTest,
} from '../bridge.mjs';
import {
  token as generateSetupToken,
  isStrongToken as setupIsStrongToken,
  hasPrivateKey as setupHasPrivateKey,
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
