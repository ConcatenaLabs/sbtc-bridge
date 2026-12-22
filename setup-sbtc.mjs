// setup-sbtc.mjs — one-time provisioning for the SBTC bridge (testnet).
//
// Idempotent-ish bootstrap that stands up everything bridge.mjs needs, using ONLY node RPC
// (it hand-rolls no crypto):
//
//   1. bitcoind (testnet4): create a descriptor wallet `sbtc-reserve` holding a 2-of-3
//      wsh(sortedmulti) over three keys we generate here. For testnet we run all operators,
//      so the reserve wallet is given all THREE private branches (it fully signs a peg-out by
//      itself -> walletprocesspsbt returns complete). One operator therefore controls the
//      reserve. Production would split these across independent operators/hosts.
//   2. Sequentia Core (`sequentiad`): in the `sbtc-bridge` wallet, issue a REISSUABLE asset named SBTC
//      with a tiny initial supply and its reissuance token kept in this wallet, so the bridge
//      is the only thing that can mint/burn SBTC.
//   3. Write config.json for bridge.mjs (RPC endpoints, the SBTC asset id, the multisig
//      descriptor + a reserve change address), and print the registry/price snippets to add.
//
// Usage:
//   SBTC_SEQ_RPC=http://user:pass@127.0.0.1:18776 \
//   SBTC_BTC_RPC=http://user:pass@127.0.0.1:48332 \
//   node setup-sbtc.mjs
//
// Re-running is safe: it reuses an existing SBTC asset id / reserve wallet if config.json
// already names them, and never re-issues.

import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const CFG_PATH = join(HERE, 'config.json');

const SEQ_RPC = process.env.SBTC_SEQ_RPC || 'http://user:pass@127.0.0.1:18776';
const BTC_RPC = process.env.SBTC_BTC_RPC || 'http://user:pass@127.0.0.1:48332';
const SEQ_WALLET = process.env.SBTC_SEQ_WALLET || 'sbtc-bridge';
const BTC_WALLET = process.env.SBTC_BTC_WALLET || 'sbtc-reserve';
const HTTP_PORT = Number(process.env.SBTC_HTTP_PORT || 9987);
// The Sequentia asset the bridge pays its OWN network fees in (open fee market, Principle 3/4: SEQ
// has NO privileged standing). Default USDX; the bridge holds only this + SBTC, never the Sequence
// token. Any producer-accepted asset works. USDX testnet asset id:
const FEE_ASSET = process.env.SBTC_FEE_ASSET || '2a515539da5e6a60caa7766ecd65bac0c10d15717ddd2088844ba58f4d04b9de';

async function rpc(url, method, params = [], wallet) {
  // Node's fetch refuses a URL with embedded credentials; move them to an Authorization header.
  const u = new URL(url);
  const auth = (u.username || u.password)
    ? 'Basic ' + Buffer.from(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password)).toString('base64')
    : null;
  u.username = ''; u.password = '';
  const clean = u.toString().replace(/\/$/, '');
  const base = wallet ? clean + '/wallet/' + encodeURIComponent(wallet) : clean;
  const headers = { 'content-type': 'application/json' };
  if (auth) headers.authorization = auth;
  const res = await fetch(base, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '1.0', id: 'sbtc-setup', method, params }),
    signal: AbortSignal.timeout(60000),
  });
  const j = await res.json().catch(() => ({ error: { message: 'bad json (HTTP ' + res.status + ')' } }));
  if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`);
  return j.result;
}
const seq = (m, p, w = SEQ_WALLET) => rpc(SEQ_RPC, m, p, w);
const btc = (m, p, w) => rpc(BTC_RPC, m, p, w);
const log = (...a) => console.log('[setup]', ...a);

// A cryptographic bearer token so the bridge HTTP API isn't open on the host.
function token() {
  return randomBytes(32).toString('hex');
}

function isStrongToken(t) {
  if (typeof t !== 'string') return false;
  const s = t.trim();
  if (!s || /^set[_-]|placeholder|changeme|example|token$/i.test(s)) return false;
  // Legacy setup tokens were 48 hex chars; require >= 64 hex chars (256 bits) if hex,
  // or >= 32 characters for non-hex custom secrets.
  if (/^[0-9a-f]+$/i.test(s)) return s.length >= 64;
  return s.length >= 32;
}

const EXT_PRV_RE = /(?<![A-Za-z0-9])[xyzuvtXYZUV]prv[1-9A-HJ-NP-Za-km-z]{4,}/;
const WIF_PRV_RE = /(?<![1-9A-HJ-NP-Za-km-z])(?:5[HJK][1-9A-HJ-NP-Za-km-z]{49}|[KLc][1-9A-HJ-NP-Za-km-z]{51}|9[1-9A-HJ-NP-Za-km-z]{50})(?![1-9A-HJ-NP-Za-km-z])/;
function hasPrivateKey(desc) {
  return typeof desc === 'string' && (EXT_PRV_RE.test(desc) || WIF_PRV_RE.test(desc));
}

async function ensureWallet(rpcFn, name, opts) {
  const wallets = await rpcFn('listwallets', []).catch(() => []);
  if (wallets.includes(name)) { log('wallet', name, 'already loaded'); return; }
  try { await rpcFn('loadwallet', [name]); log('loaded wallet', name); return; }
  catch { /* not created yet */ }
  await rpcFn('createwallet', opts);
  log('created wallet', name);
}

// ---- 1. Bitcoin reserve multisig ------------------------------------------------
async function setupReserve(existing) {
  await ensureWallet(btc, BTC_WALLET,
    // descriptor wallet, NOT blank, can hold private keys, disable auto-avoid so change control is explicit
    [BTC_WALLET, false, false, '', false, true, true]);

  if (existing && existing.multisig_desc && existing.change_addr) {
    if (hasPrivateKey(existing.multisig_desc)) {
      const pubInfo = await btc('getdescriptorinfo', [existing.multisig_desc]);
      if (hasPrivateKey(pubInfo.descriptor)) throw new Error('could not strip private keys from existing multisig_desc');
      log('converted existing multisig_desc to public descriptor form');
      return { multisig_desc: pubInfo.descriptor, change_addr: existing.change_addr };
    }
    log('reusing reserve descriptor from config.json');
    return { multisig_desc: existing.multisig_desc, change_addr: existing.change_addr };
  }

  // Generate three independent key branches. For a testnet bridge we run all operators, so we
  // simply mint three HD seeds via throwaway wallets and read their private descriptors.
  const branches = [];
  for (let i = 0; i < 3; i++) {
    const w = BTC_WALLET + '-op' + (i + 1);
    await ensureWallet(btc, w, [w, false, false, '', false, true, true]);
    const descs = await btc('listdescriptors', [true], w);       // include private keys
    // Pick the external (0/*) wpkh/pkh branch and reduce it to its key origin -> xprv/*.
    const d = (descs.descriptors || []).find((x) => /pkh\(/.test(x.desc) && x.desc.includes('/0/'));
    if (!d) throw new Error('no usable private descriptor in ' + w);
    // Extract the [origin]xprv.../0/* core so we can compose a multisig branch (drop the wrapping wpkh()).
    const m = d.desc.match(/\((\[[^\]]+\][^)]*?)\)/);
    if (!m) throw new Error('could not parse key from descriptor: ' + d.desc);
    branches.push(m[1].replace(/\/0\/\*/, '/*'));
  }

  const inner = `wsh(sortedmulti(2,${branches.join(',')}))`;
  const info = await btc('getdescriptorinfo', [inner]);
  const publicDesc = info.descriptor;                            // public xpub/tpub canonical form + checksum
  if (hasPrivateKey(publicDesc)) throw new Error('getdescriptorinfo returned private key material in public descriptor');
  const privExtDesc = `${inner}#${info.checksum}`;
  const intInner = inner.replace(/\/\*/g, '/1/*');
  const intInfo = await btc('getdescriptorinfo', [intInner]);
  const privIntDesc = `${intInner}#${intInfo.checksum}`;

  // Import the private multisig descriptors (ranged, external + internal) into the reserve wallet
  // so it can watch deposits AND sign releases on testnet, while persisting ONLY the public
  // descriptor (publicDesc) to config.json so no private key ever enters config or /status.
  const imported = await btc('importdescriptors', [[
    { desc: privExtDesc, range: [0, 9999], timestamp: 'now', active: true, internal: false },
    { desc: privIntDesc, range: [0, 9999], timestamp: 'now', active: true, internal: true },
  ]], BTC_WALLET);
  for (const r of imported || []) {
    if (!r || !r.success) throw new Error('importdescriptors failed: ' + JSON.stringify(r?.error || r));
  }

  const change_addr = await btc('getnewaddress', ['reserve-change'], BTC_WALLET);
  log('reserve multisig ready; sample change addr', change_addr);
  return { multisig_desc: publicDesc, change_addr };
}

// ---- 2. Sequentia SBTC asset ----------------------------------------------------
async function setupSbtcAsset(existing) {
  await ensureWallet(seq, SEQ_WALLET, [SEQ_WALLET]);

  if (existing && existing.sbtc_asset && existing.sbtc_asset !== 'SBTC_ASSET_ID_HEX') {
    log('reusing SBTC asset', existing.sbtc_asset);
    return existing.sbtc_asset;
  }

  // Issue a REISSUABLE asset: initial supply tiny (bridge float), 1 reissuance token kept here so
  // ONLY this wallet (the bridge) can mint more. blind=false: SBTC is a transparent asset by default
  // (matches Sequentia's transparent-by-default identity). The FEE is paid in FEE_ASSET (USDX), not
  // the Sequence token — Principle 3/4: fees work in any accepted asset, SEQ is not privileged. Params:
  // [assetamount, tokenamount, blind, contract_hash, fee_asset].
  const res = await seq('issueasset', [0.001, 1, false, null, FEE_ASSET]);
  log('issued SBTC asset', res.asset, 'reissuance token', res.token, 'issuance tx', res.txid, '(fee paid in', FEE_ASSET.slice(0, 8) + '…)');
  return res.asset;
}

function buildConfig(existing, reserve, sbtc_asset, warnFn = log) {
  const exSeq = (existing && existing.seq) || {};
  const exBtc = (existing && existing.btc) || {};
  const exHttp = (existing && existing.http) || {};

  const allowLowMinConf = exBtc.allow_low_min_conf === true || exBtc.regtest === true || exBtc.network === 'regtest';
  const minConfFloor = allowLowMinConf ? 1 : 6;
  const rawMinConf = Number(exBtc.min_conf ?? 6);
  const btcMinConf = Number.isFinite(rawMinConf) ? Math.max(minConfFloor, Math.trunc(rawMinConf)) : minConfFloor;

  const rawMinPegout = Number(exBtc.min_pegout_sats ?? 10000);
  const minPegoutSats = Number.isFinite(rawMinPegout) ? Math.max(546, Math.trunc(rawMinPegout)) : 10000;

  if (exBtc.release_min_conf !== undefined && exBtc.release_min_conf !== null) {
    const rmc = Number(exBtc.release_min_conf);
    if (!Number.isSafeInteger(rmc) || rmc < 1) {
      throw new Error(`existing btc.release_min_conf must be a positive integer (got ${JSON.stringify(exBtc.release_min_conf)})`);
    }
  }

  let httpToken = exHttp.token;
  if (!isStrongToken(httpToken)) {
    if (httpToken) warnFn('WARNING: rotating weak or placeholder http.token to a 256-bit random token');
    httpToken = token();
  } else {
    httpToken = httpToken.trim();
  }

  return {
    ...(existing || {}),
    seq: {
      ...exSeq,
      rpc: SEQ_RPC,
      wallet: SEQ_WALLET,
      sbtc_asset,
      fee_asset: exSeq.fee_asset || FEE_ASSET,
      min_conf: Math.max(1, Number(exSeq.min_conf ?? 1) || 1),
    },
    btc: {
      ...exBtc,
      rpc: BTC_RPC,
      wallet: BTC_WALLET,
      multisig_desc: reserve.multisig_desc,
      change_addr: reserve.change_addr,
      min_conf: btcMinConf,
      min_pegout_sats: minPegoutSats,
      fee_sat_vb: exBtc.fee_sat_vb ?? 2,
    },
    http: {
      ...exHttp,
      host: exHttp.host || '127.0.0.1',
      port: exHttp.port || HTTP_PORT,
      token: httpToken,
    },
    poll_ms: (existing && existing.poll_ms) || 15000,
  };
}

async function main() {
  const existing = existsSync(CFG_PATH) ? JSON.parse(readFileSync(CFG_PATH, 'utf8')) : null;

  log('provisioning reserve multisig on bitcoind…');
  const reserve = await setupReserve(existing && existing.btc);

  log('issuing / locating SBTC asset on Sequentia…');
  const sbtc_asset = await setupSbtcAsset(existing && existing.seq);

  const cfg = buildConfig(existing, reserve, sbtc_asset, log);
  writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2));
  log('wrote', CFG_PATH);

  // The registry entry for SBTC (operator-verified, zero-contract legacy shape, like the demo
  // assets). SBTC is issued with no on-chain contract_hash, so it can never pass cryptographic
  // verification; as the testnet registry operator we vouch for it directly.
  const seedEntry = {
    asset_id: sbtc_asset,
    operator_verified: true,
    contract: {
      name: 'Pegged Bitcoin', ticker: 'SBTC', precision: 8,
      entity: { domain: 'sequentia.io' },
      issuer_pubkey: '020000000000000000000000000000000000000000000000000000000000000000',
      version: 0,
    },
  };

  // If the registry seed file is given, patch the SBTC entry in place (real asset id) so the
  // change can be committed through git. Otherwise just print it.
  const seedFile = process.env.SBTC_REGISTRY_SEED;
  if (seedFile && existsSync(seedFile)) {
    const arr = JSON.parse(readFileSync(seedFile, 'utf8'));
    const i = arr.findIndex((e) => e && e.contract && String(e.contract.ticker).toUpperCase() === 'SBTC');
    if (i >= 0) arr[i] = { ...arr[i], ...seedEntry }; else arr.push(seedEntry);
    writeFileSync(seedFile, JSON.stringify(arr, null, 2) + '\n');
    log('patched registry seed', seedFile, '(commit + redeploy the registry to serve SBTC)');
  } else {
    console.log('\n=== add SBTC to the registry seed (sequentia-registry/seed/legacy-assets.json) ===');
    console.log(JSON.stringify(seedEntry, null, 2));
  }

  console.log('\n=== price-server: SBTC is priced exactly as BTC (feed_aliases in config.json) ===');
  console.log('  "feed_aliases": { "SBTC": "tBTC" }   # the feed keys Bitcoin as tBTC');
  console.log('\nNext: start the bridge -> `node bridge.mjs`');
}

export { token, isStrongToken, hasPrivateKey, buildConfig };

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error('[setup] FAILED:', e.message); process.exit(1); });
}
