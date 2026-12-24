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
const EXT_PRV_GLOBAL_RE = new RegExp(EXT_PRV_RE.source, 'g');
const WIF_PRV_GLOBAL_RE = new RegExp(WIF_PRV_RE.source, 'g');
const CHECKSUM_RE = /^[0-9a-z]{8}$/i;
function hasPrivateKey(desc) {
  return typeof desc === 'string' && (EXT_PRV_RE.test(desc) || WIF_PRV_RE.test(desc));
}
function redactPrivateKeys(text) {
  return String(text ?? '')
    .replace(EXT_PRV_GLOBAL_RE, '[REDACTED]')
    .replace(WIF_PRV_GLOBAL_RE, '[REDACTED]');
}

async function ensureWallet(rpcFn, name, opts, logFn = log) {
  const wallets = await rpcFn('listwallets', []).catch(() => []);
  if (wallets.includes(name)) { logFn('wallet', name, 'already loaded'); return; }
  try { await rpcFn('loadwallet', [name]); logFn('loaded wallet', name); return; }
  catch { /* not created yet */ }
  await rpcFn('createwallet', opts);
  logFn('created wallet', name);
}

function parsePrivateBranch(desc, walletName) {
  // Extract the [origin]xprv.../0/* core so we can compose a multisig branch (drop the wrapping wpkh()).
  const m = typeof desc === 'string' && desc.match(/\((\[[^\]]+\][^)]*?)\)/);
  if (!m) throw new Error('could not parse key from private descriptor in ' + walletName);
  const branch = m[1].replace(/\/0\/\*/, '/*');
  if (!hasPrivateKey(branch)) {
    throw new Error('descriptor branch in ' + walletName + ' does not contain a private key');
  }
  return branch;
}

// ---- 1. Bitcoin reserve multisig ------------------------------------------------
async function setupReserve(existing, { btcRpc = btc, wallet = BTC_WALLET, logFn = log } = {}) {
  try {
    await ensureWallet(btcRpc, wallet,
      // descriptor wallet, NOT blank, can hold private keys, disable auto-avoid so change control is explicit
      [wallet, false, false, '', false, true, true], logFn);

    if (existing && existing.multisig_desc && existing.change_addr) {
      if (hasPrivateKey(existing.multisig_desc)) {
        const pubInfo = await btcRpc('getdescriptorinfo', [existing.multisig_desc]);
        if (!pubInfo || typeof pubInfo.descriptor !== 'string' || !pubInfo.descriptor || hasPrivateKey(pubInfo.descriptor)) {
          throw new Error('could not strip private keys from existing multisig_desc');
        }
        logFn('converted existing multisig_desc to public descriptor form');
        return { multisig_desc: pubInfo.descriptor, change_addr: existing.change_addr };
      }
      logFn('reusing reserve descriptor from config.json');
      return { multisig_desc: existing.multisig_desc, change_addr: existing.change_addr };
    }

    // Generate three independent key branches. For a testnet bridge we run all operators, so we
    // simply mint three HD seeds via throwaway wallets and read their private descriptors.
    const branches = [];
    for (let i = 0; i < 3; i++) {
      const w = wallet + '-op' + (i + 1);
      await ensureWallet(btcRpc, w, [w, false, false, '', false, true, true], logFn);
      const descs = await btcRpc('listdescriptors', [true], w);       // include private keys
      // Pick the external (0/*) wpkh/pkh branch and reduce it to its key origin -> xprv/*.
      const d = (descs.descriptors || []).find((x) => /pkh\(/.test(x.desc) && x.desc.includes('/0/'));
      if (!d) throw new Error('no usable private descriptor in ' + w);
      branches.push(parsePrivateBranch(d.desc, w));
    }

    const inner = `wsh(sortedmulti(2,${branches.join(',')}))`;
    const info = await btcRpc('getdescriptorinfo', [inner]);
    const publicDesc = info?.descriptor;                            // public xpub/tpub canonical form + checksum
    if (typeof publicDesc !== 'string' || !publicDesc) {
      throw new Error('getdescriptorinfo returned no public descriptor');
    }
    if (hasPrivateKey(publicDesc)) throw new Error('getdescriptorinfo returned private key material in public descriptor');
    if (typeof info.checksum !== 'string' || !CHECKSUM_RE.test(info.checksum)) {
      throw new Error('getdescriptorinfo returned invalid checksum for external reserve descriptor');
    }
    const privExtDesc = `${inner}#${info.checksum}`;
    if (!hasPrivateKey(privExtDesc)) throw new Error('external reserve import descriptor lost private key material');

    const intInner = inner.replace(/\/\*/g, '/1/*');
    const intInfo = await btcRpc('getdescriptorinfo', [intInner]);
    if (typeof intInfo?.checksum !== 'string' || !CHECKSUM_RE.test(intInfo.checksum)) {
      throw new Error('getdescriptorinfo returned invalid checksum for internal reserve descriptor');
    }
    const privIntDesc = `${intInner}#${intInfo.checksum}`;
    if (!hasPrivateKey(privIntDesc)) throw new Error('internal reserve import descriptor lost private key material');

    // Import the private multisig descriptors (ranged, external + internal) into the reserve wallet
    // so it can watch deposits AND sign releases on testnet, while persisting ONLY the public
    // descriptor (publicDesc) to config.json so no private key ever enters config or /status.
    const imported = await btcRpc('importdescriptors', [[
      { desc: privExtDesc, range: [0, 9999], timestamp: 'now', active: true, internal: false },
      { desc: privIntDesc, range: [0, 9999], timestamp: 'now', active: true, internal: true },
    ]], wallet);
    if (!Array.isArray(imported) || imported.length !== 2) {
      throw new Error('importdescriptors returned unexpected response');
    }
    for (const r of imported) {
      if (!r || !r.success) throw new Error('importdescriptors failed: ' + redactPrivateKeys(JSON.stringify(r?.error || r)));
    }

    const change_addr = await btcRpc('getnewaddress', ['reserve-change'], wallet);
    logFn('reserve multisig ready; sample change addr', change_addr);
    return { multisig_desc: publicDesc, change_addr };
  } catch (e) {
    throw new Error(redactPrivateKeys(e?.message || e));
  }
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
    const rawRmc = exBtc.release_min_conf;
    const rmc = (typeof rawRmc === 'boolean' || (typeof rawRmc === 'string' && rawRmc.trim() === '')) ? NaN : Number(rawRmc);
    if (!Number.isSafeInteger(rmc) || rmc < 1) {
      throw new Error(`existing btc.release_min_conf must be a positive integer (got ${JSON.stringify(exBtc.release_min_conf)})`);
    }
  }

  let releaseMinAnchorDepth;
  if (exBtc.release_min_anchor_depth !== undefined && exBtc.release_min_anchor_depth !== null) {
    const rawRmad = exBtc.release_min_anchor_depth;
    const rmad = (typeof rawRmad === 'boolean' || (typeof rawRmad === 'string' && rawRmad.trim() === '')) ? NaN : Number(rawRmad);
    if (!Number.isSafeInteger(rmad) || rmad < 1) {
      throw new Error(`existing btc.release_min_anchor_depth must be a positive integer (got ${JSON.stringify(exBtc.release_min_anchor_depth)})`);
    }
    releaseMinAnchorDepth = Math.max(btcMinConf, rmad);
  } else {
    releaseMinAnchorDepth = allowLowMinConf ? Math.max(btcMinConf, 1) : Math.max(btcMinConf, 12);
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
      release_min_anchor_depth: releaseMinAnchorDepth,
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

export { token, isStrongToken, hasPrivateKey, setupReserve, buildConfig };

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error('[setup] FAILED:', redactPrivateKeys(e.message)); process.exit(1); });
}
