// SBTC bridge — an independent, application-level BTC<->SBTC custody bridge for Sequentia.
//
// SBTC is a NORMAL reissuable Sequentia asset (its reissuance token lives in this bridge's
// Sequentia wallet). The reserve BTC lives in an N-of-M multisig on Bitcoin (testnet4). This
// service is the ONLY thing that mints/burns SBTC and moves the reserve, and it does so 1:1:
//
//   PEG-IN   real BTC deposited to a bridge address  ->  reissue SBTC 1:1 to the user on Sequentia
//   PEG-OUT  SBTC returned to a bridge address        ->  release reserve BTC 1:1 to the user on Bitcoin
//
// It hand-rolls no crypto: the Sequentia node signs the reissuance/send, and bitcoind (with the
// multisig descriptor) signs the reserve release via PSBT. It is a trusted bridge — users trust
// the N operators to keep the reserve 1:1 and not abscond (no BTC peg can be trustless without
// Bitcoin covenants). See DESIGN.md.
//
// SECURITY INVARIANTS (enforced below):
//  - Idempotent: every BTC deposit (by outpoint) and every SBTC return (by outpoint) is processed
//    AT MOST ONCE — a persisted `done` set keyed by outpoint gates both directions.
//  - 1:1 only: SBTC is reissued ONLY against a CONFIRMED BTC deposit, for exactly its sats; reserve
//    BTC is released ONLY against an SBTC return in a FINAL block whose Bitcoin anchor is buried
//    (returnIsFinal), for exactly its sats (minus the BTC fee).
//  - No unbacked mint, no double-release, no permanent wedge: an outpoint is marked PENDING before
//    the irreversible action and DONE (with the real txid) after it. A crash or an ambiguous RPC
//    failure (tx relayed but the response was lost) is never blind-retried and never blind-cleared:
//    the pending record is RECONCILED against chain state (`verifyPeginCredit`/`verifyPegoutRelease`,
//    and `reconcileOnBoot` at startup). We re-do the action ONLY when the chain positively shows it
//    did NOT broadcast; if it did broadcast we complete the record; if we cannot tell we leave the
//    sentinel and refuse to act (fail closed). This gives both at-most-once AND at-least-once.

import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { MintLimiter } from './limiter.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CFG_PATH = process.env.SBTC_BRIDGE_CONFIG || join(HERE, 'config.json');
const STATE_PATH = process.env.SBTC_BRIDGE_STATE || join(HERE, 'state.json');

const DEFAULT_BTC_MIN_CONF = 6;
const DEFAULT_RELEASE_MIN_ANCHOR_DEPTH = 6;
const DEFAULT_RELEASE_MIN_CONF = 1;
const DEFAULT_REORG_FINAL_DEPTH = 100;
const DEFAULT_MIN_PEGOUT_SATS = 10000;
const HARD_DUST_FLOOR_SATS = 546;

// ---- runtime context --------------------------------------------------------
// Populated by main() from config.json; overridable in tests via __configureForTest(). Keeping these
// mutable (rather than top-level file/network side effects at import time) is what lets the scan and
// reconcile logic be unit-tested against a mock chain, with no live node and no config file.
let STATE = { pegins: {}, pegouts: {}, done: {}, next_index: 0 };
let SEQ = null, BTC = null, HTTPCFG = {};
let SEQ_MIN_CONF = 1, BTC_MIN_CONF = DEFAULT_BTC_MIN_CONF;
let RELEASE_MIN_ANCHOR_DEPTH = DEFAULT_RELEASE_MIN_ANCHOR_DEPTH;
let RELEASE_MIN_CONF = DEFAULT_RELEASE_MIN_CONF;
let REORG_FINAL_DEPTH = DEFAULT_REORG_FINAL_DEPTH;
let MIN_PEGOUT_SATS = DEFAULT_MIN_PEGOUT_SATS, POLL_MS = 15000;
// Credit a deposit only once it is buried on Bitcoin's active chain and
// Sequentia's Bitcoin anchor covers its block. On by default; unit tests whose
// mock chains have no anchor turn it off via __configureForTest.
let REQUIRE_ANCHOR = true;
// Re-verify credited BTC deposits against Bitcoin's active chain so a deep reorg
// or double-spend raises a critical alarm and halts further minting. Always on in
// production; unit tests with minimal Bitcoin RPC stubs turn it off unless enabled.
let VERIFY_CREDITED_DEPOSITS = true;
let seqrpc = null, btcrpc = null;
// The mint limiter (limiter.mjs), when `seq.mint_limiter` is configured: every
// reissuance of SBTC is then a spend of the covenant that holds its token, and
// the wallet never reissues bare.
let LIMITER = null;

function resolveBtcMinConf(btcCfg = {}) {
  const allowLow = btcCfg?.allow_low_min_conf === true || btcCfg?.regtest === true || btcCfg?.network === 'regtest';
  const floor = allowLow ? 1 : DEFAULT_BTC_MIN_CONF;
  const raw = btcCfg?.min_conf ?? DEFAULT_BTC_MIN_CONF;
  const n = Number(raw);
  if (!Number.isFinite(n)) return floor;
  return Math.max(floor, Math.trunc(n));
}

function resolveReleaseMinAnchorDepth(btcCfg = {}, btcMinConf = resolveBtcMinConf(btcCfg)) {
  const allowLow = btcCfg?.allow_low_min_conf === true || btcCfg?.regtest === true || btcCfg?.network === 'regtest';
  const floor = Math.max(allowLow ? 1 : DEFAULT_RELEASE_MIN_ANCHOR_DEPTH, btcMinConf);
  const raw = btcCfg?.release_min_anchor_depth;
  if (raw === undefined || raw === null) return floor;
  const n = (typeof raw === 'boolean' || (typeof raw === 'string' && raw.trim() === '')) ? NaN : Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`btc.release_min_anchor_depth must be a positive integer (got ${JSON.stringify(raw)})`);
  }
  return Math.max(floor, n);
}

function resolveReleaseMinConf(btcCfg = {}) {
  if (btcCfg?.release_min_conf === undefined || btcCfg?.release_min_conf === null) {
    return DEFAULT_RELEASE_MIN_CONF;
  }
  const raw = btcCfg.release_min_conf;
  const n = (typeof raw === 'boolean' || (typeof raw === 'string' && raw.trim() === '')) ? NaN : Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`btc.release_min_conf must be a positive integer (got ${JSON.stringify(btcCfg.release_min_conf)})`);
  }
  return n;
}

function resolveMinPegoutSats(btcCfg = {}) {
  const raw = btcCfg?.min_pegout_sats ?? DEFAULT_MIN_PEGOUT_SATS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MIN_PEGOUT_SATS;
  return Math.max(HARD_DUST_FLOOR_SATS, Math.trunc(n));
}

// ---- private-key guards -----------------------------------------------------
// Public descriptor fields and /status must NEVER carry or publish extended
// private keys (xprv/tprv/yprv/zprv/uprv/vprv) or WIF private keys.
const EXT_PRV_TEST_RE = /(?<![A-Za-z0-9])[xyzuvtXYZUV]prv[1-9A-HJ-NP-Za-km-z]{4,}/;
const WIF_PRV_TEST_RE = /(?<![1-9A-HJ-NP-Za-km-z])(?:5[HJK][1-9A-HJ-NP-Za-km-z]{49}|[KLc][1-9A-HJ-NP-Za-km-z]{51}|9[1-9A-HJ-NP-Za-km-z]{50})(?![1-9A-HJ-NP-Za-km-z])/;
const EXT_PRV_GLOBAL_RE = new RegExp(EXT_PRV_TEST_RE.source, 'g');
const WIF_PRV_GLOBAL_RE = new RegExp(WIF_PRV_TEST_RE.source, 'g');

function descriptorHasPrivateKey(desc) {
  if (typeof desc !== 'string' || !desc) return false;
  return EXT_PRV_TEST_RE.test(desc) || WIF_PRV_TEST_RE.test(desc);
}

function sanitizeDescriptor(desc) {
  if (desc == null) return null;
  const s = String(desc);
  if (!descriptorHasPrivateKey(s)) return s;
  return s
    .replace(/#[0-9a-z]{8}$/i, '')
    .replace(EXT_PRV_GLOBAL_RE, '[REDACTED]')
    .replace(WIF_PRV_GLOBAL_RE, '[REDACTED]');
}

function assertSafeBtcConfig(btcCfg) {
  if (!btcCfg || typeof btcCfg !== 'object') throw new Error('btc configuration is required');
  for (const field of ['multisig_desc', 'public_desc', 'change_addr']) {
    if (btcCfg[field] !== undefined && btcCfg[field] !== null && descriptorHasPrivateKey(String(btcCfg[field]))) {
      throw new Error(`refusing configuration with private key material in btc.${field}; use public xpub/tpub descriptors only`);
    }
  }
  resolveReleaseMinAnchorDepth(btcCfg);
  resolveReleaseMinConf(btcCfg);
}

// ---- persisted state --------------------------------------------------------
// { pegins:  { [btcDepositAddr]: { seq_recipient, created } },
//   pegouts: { [seqReturnAddr]: { btc_dest, created } },
//   done:    { ["btc:"+txid+":"+vout]: <entry>, ["seq:"+txid+":"+vout]: <entry> },
//   next_index: n }
// A `done` entry is one of:
//   { stage: 'pending',     txid: null|<txid>, mint_txid?: <txid>, inputs?: [...], at } — action started/in-flight
//   { stage: 'broadcast',   txid: <txid>, inputs?: [...], at }                          — peg-out BTC tx broadcast, awaiting confirmation
//   { stage: 'done',        txid: <txid>, at }                                          — action confirmed/completed
//   { stage: 'quarantined', txid: null, reason: <str>, at }                             — terminal dust/invalid return, not retried
// Legacy states from earlier builds — a bare string '' / 'crediting' / 'releasing' (placeholder) or a
// bare txid string (completed) — are still understood (see doneEntry()).
function loadState() {
  if (!existsSync(STATE_PATH)) return { pegins: {}, pegouts: {}, done: {}, next_index: 0 };
  try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); }
  catch { throw new Error('state.json is corrupt — refusing to run a custody service on unreadable state'); }
}
function defaultSaveState() {
  // atomic write: tmp + rename, so a crash never leaves half-written custody state.
  const tmp = STATE_PATH + '.tmp';
  writeFileSync(tmp, JSON.stringify(STATE, null, 2));
  renameSync(tmp, STATE_PATH);
}
let saveState = defaultSaveState;

// ---- done-set accessors -----------------------------------------------------
function doneEntry(key) {
  const v = STATE.done[key];
  if (v === undefined) return undefined;
  if (typeof v === 'string') {
    // legacy encoding: placeholder strings = pending (but un-attributable -> fail closed on reconcile),
    // any other non-empty string = a completed txid.
    if (v === '' || v === 'crediting' || v === 'releasing') return { stage: 'pending', txid: null, legacy: true };
    return { stage: 'done', txid: v };
  }
  return v;
}
function isCompleted(key) { const e = doneEntry(key); return !!(e && e.stage === 'done'); }
function isQuarantined(key) { const e = doneEntry(key); return !!(e && e.stage === 'quarantined'); }
function preservedPendingFields(prev) {
  if (!prev || typeof prev !== 'object') return {};
  const keep = {};
  // Never overwrite an existing mint_txid (or its owed credit sats) on retry,
  // and never drop pinned_inputs on an evicted broadcast peg-out replacement.
  if (prev.mint_txid) {
    keep.mint_txid = prev.mint_txid;
    if (prev.mint_atoms !== undefined) keep.mint_atoms = prev.mint_atoms;
    if (prev.mint_kind !== undefined) keep.mint_kind = prev.mint_kind;
    if (prev.sats !== undefined) keep.sats = prev.sats;
  }
  if (Array.isArray(prev.pinned_inputs) && prev.pinned_inputs.length) {
    keep.pinned_inputs = prev.pinned_inputs;
  }
  if (prev.pinned_blocked) keep.pinned_blocked = prev.pinned_blocked;
  return keep;
}
function markPending(key, extra = {}) {
  const prev = doneEntry(key);
  const keep = preservedPendingFields(prev);
  STATE.done[key] = { stage: 'pending', txid: null, ...extra, ...keep, at: Math.floor(Date.now() / 1000) };
  saveState();
}
function markBroadcast(key, txid, extra = {}) {
  const prev = doneEntry(key);
  const inputs = extra.inputs ?? prev?.inputs ?? prev?.pinned_inputs;
  const pinned = extra.pinned_inputs ?? prev?.pinned_inputs;
  STATE.done[key] = {
    stage: 'broadcast',
    txid: String(txid),
    ...(Array.isArray(inputs) && inputs.length ? { inputs } : {}),
    ...(Array.isArray(pinned) && pinned.length ? { pinned_inputs: pinned } : {}),
    at: Math.floor(Date.now() / 1000),
  };
  saveState();
}
function markDone(key, txid, extra = {}) {
  STATE.done[key] = { stage: 'done', txid: String(txid), ...extra, at: Math.floor(Date.now() / 1000) };
  saveState();
}
function markQuarantined(key, reason, extra = {}) {
  const prev = doneEntry(key);
  const keep = preservedPendingFields(prev);
  STATE.done[key] = { stage: 'quarantined', txid: null, reason: String(reason), ...extra, ...keep, at: Math.floor(Date.now() / 1000) };
  saveState();
}
function clearSentinel(key) { delete STATE.done[key]; saveState(); }

// ---- JSON-RPC ---------------------------------------------------------------
async function rpc(url, method, params = [], wallet) {
  // Node's fetch (undici) refuses a URL that embeds credentials (http://user:pass@host), so pull them
  // out into an Authorization: Basic header and use a credential-free URL.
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
    body: JSON.stringify({ jsonrpc: '1.0', id: 'sbtc-bridge', method, params }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await res.json().catch(() => ({ error: { message: 'bad json (HTTP ' + res.status + ')' } }));
  if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`);
  return j.result;
}

const log = (...a) => console.log(new Date().toISOString(), '[sbtc-bridge]', ...a);
const err = (...a) => console.error(new Date().toISOString(), '[sbtc-bridge]', ...a);
const doneKey = (chain, txid, vout) => `${chain}:${txid}:${vout}`;
const sat = (btc) => Math.round(Number(btc) * 1e8);       // BTC-float -> sats (both chains use 8dp)
const btcAmt = (sats) => (Number(sats) / 1e8).toFixed(8); // sats -> 8dp string
// Strict conversions for liability sums (peg-out earmark, /status): a malformed amount THROWS rather
// than being coerced (Number(null) = 0, Number(true) = 1, NaN) into a short or bogus figure.
const DECIMAL_RE = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
const showAmount = (v) => (typeof v === 'number' ? String(v) : JSON.stringify(v) ?? String(v));
function strictSat(btc, what) {
  const ok = (typeof btc === 'number' && Number.isFinite(btc)) || (typeof btc === 'string' && DECIMAL_RE.test(btc));
  const s = ok ? sat(btc) : NaN;
  if (!Number.isSafeInteger(s) || s <= 0) throw new Error(`invalid amount ${showAmount(btc)} for ${what}`);
  return s;
}
function strictSats(sats, what) {
  const ok = (typeof sats === 'number') || (typeof sats === 'string' && /^\d+$/.test(sats));
  const s = ok ? Number(sats) : NaN;
  if (!Number.isSafeInteger(s) || s <= 0) throw new Error(`invalid sats ${showAmount(sats)} for ${what}`);
  return s;
}
const PEGIN_MARKER = (key) => 'sbtc-pegin:' + key;        // unique wallet comment stamped on each credit send

// ---- reconciliation: did the irreversible action already broadcast? ---------
// These answer the ONLY question that makes ambiguous failures safe: for THIS outpoint, is the
// credit/release already on-chain? 'confirmed' -> complete the record with the real txid; 'absent' ->
// positively never broadcast, safe to (re)do; 'unknown' -> cannot tell (node down, or an un-attributable
// legacy placeholder) -> caller must leave the sentinel and NOT act.
async function verifyPeginCredit(key, entry) {
  // The credit send stamps the deposit outpoint as its wallet comment, so a broadcast credit is always
  // findable even when the sendtoaddress response was lost.
  const marker = PEGIN_MARKER(key);
  let txs;
  try { txs = await seqrpc('listtransactions', ['*', 10000, 0, true]); }
  catch (e) { return { status: 'unknown', reason: 'listtransactions failed: ' + e.message }; }
  for (const t of txs || []) {
    if (t && t.category === 'send' && t.comment === marker && t.txid) return { status: 'confirmed', txid: t.txid };
  }
  // No marked send exists. For a placeholder written by the current code that means the credit never
  // broadcast (the marker is set atomically with the send). A legacy placeholder carried no marker, so
  // its absence proves nothing — refuse to retry (would double-credit); leave it for manual reconcile.
  if (entry && entry.legacy) return { status: 'unknown', reason: 'legacy peg-in placeholder without marker; manual reconcile required' };
  return { status: 'absent' };
}
async function verifyPegoutRelease(key, entry) {
  // We record the finalized txid + the reserve inputs it spends BEFORE broadcasting, so a broadcast
  // release is findable by txid (it is a wallet tx: it spends the multisig and pays change back to it).
  // A broadcast release stays in 'broadcast' until confirmed on Bitcoin (confirmations >= RELEASE_MIN_CONF)
  // so its returned SBTC is not recycled as peg-in float at 0-conf.
  const releaseMinConf = RELEASE_MIN_CONF;
  if (entry && entry.txid) {
    let conflicted = false;
    try {
      const gt = await btcrpc('gettransaction', [entry.txid]);
      if (gt && gt.txid) {
        const conf = Number(gt.confirmations ?? 0);
        if (conf >= releaseMinConf) return { status: 'confirmed', txid: gt.txid };
        if (conf >= 0) return { status: 'broadcast', txid: gt.txid };
        conflicted = true;
      }
    } catch (e) {
      if (!/Invalid or non-wallet transaction id/i.test(e.message)) {
        return { status: 'unknown', reason: 'gettransaction failed: ' + e.message };
      }
      // "Invalid or non-wallet transaction id" -> never broadcast or evicted from wallet; cross-check inputs.
    }
    if (Array.isArray(entry.inputs) && entry.inputs.length) {
      for (const inp of entry.inputs) {
        let utxo;
        try { utxo = await btcrpc('gettxout', [inp.txid, inp.vout, true]); }
        catch (e) { return { status: 'unknown', reason: 'gettxout failed: ' + e.message }; }
        if (utxo === null) {
          // The reserve input is already spent, yet our release tx is absent/conflicted: something else
          // moved this reserve UTXO. Do NOT release again — fail closed for a human.
          return { status: 'unknown', reason: 'reserve input ' + inp.txid + ':' + inp.vout + ' spent by an unrecognized tx' };
        }
      }
      // Txid absent/conflicted AND every reserve input still unspent -> safe to rebuild/retry.
      return { status: 'absent', ...(conflicted ? { conflicted: true } : {}) };
    }
    return { status: 'unknown', reason: 'peg-out placeholder has a txid but no recorded inputs to verify' };
  }
  // No txid recorded. The current code computes+persists the txid strictly before sendrawtransaction, so
  // a txid-less non-legacy placeholder means the release never broadcast. A legacy 'releasing' placeholder
  // carries no txid and cannot be attributed -> fail closed.
  if (entry && entry.legacy) return { status: 'unknown', reason: 'legacy peg-out placeholder without txid; manual reconcile required' };
  return { status: 'absent' };
}

// ---- the mint limiter ---------------------------------------------------------
// With `seq.mint_limiter` configured, SBTC is reissued only by a spend of the
// mint limiter covenant that holds its reissuance token (limiter.mjs). The
// covenant caps what one window of blocks can mint, and the cold key's brake
// stops it; the bridge holds only the operator key.

/** Mints `atoms` of SBTC to this wallet through the limiter for credit `key`,
 *  recording the transaction id on the credit's pending entry BEFORE the
 *  broadcast. Returns the txid. Throws (with `waiting`) when the covenant would
 *  refuse, before anything is built. */
async function limiterMint(atoms, key) {
  const rec = await LIMITER.reconcile(limiterRecord());
  if (!rec) throw Object.assign(new Error(limiterBlocked() ?? "the mint limiter's coin is being followed"), { waiting: true });
  if (rec.foreignMint) throw Object.assign(new Error(`a mint this bridge did not sign spent the limiter (${rec.foreignMint.txid}); minting is stopped for a human`), { waiting: true });
  const built = await LIMITER.buildMint(rec, atoms);
  markPending(key, { mint_txid: built.txid, mint_atoms: String(atoms), mint_kind: 'limiter' });
  await seqrpc('sendrawtransaction', [built.hex]);
  LIMITER.advance(rec, built);
  return built.txid;
}

/** Where a limiter mint stands: 'confirmed', 'pending' (in the mempool),
 *  'absent' (the wallet never took it, or it was displaced), 'unknown'. */
async function limiterMintFate(txid) {
  try {
    const t = await seqrpc('gettransaction', [txid]);
    if (t.confirmations >= 1) return 'confirmed';
    if (t.confirmations < 0) return 'absent';
    return 'pending';
  } catch (e) {
    return /Invalid or non-wallet transaction id/i.test(e.message) ? 'absent' : 'unknown';
  }
}

function limiterRecord() {
  const rec = LIMITER.load();
  if (!rec) throw Object.assign(new Error(limiterBlocked()), { waiting: true });
  return rec;
}

/** Why the limiter cannot mint at all, or null. */
function limiterBlocked() {
  const rec = LIMITER.load();
  if (!rec) return 'the SBTC reissuance token is not in its mint limiter yet (run limiter-move.mjs)';
  if (rec.recovered) return `the cold key recovered the SBTC token from its mint limiter (${rec.recovered.txid}); minting waits for a new limiter`;
  return null;
}

// ---- address validation & SBTC wallet balance -------------------------------
function isConfidentialValidation(v) {
  if (!v || typeof v !== 'object') return false;
  if (v.isconfidential === true) return true;
  if (v.isconfidential === false) return false;
  return typeof v.confidential_key === 'string' && v.confidential_key.length > 0;
}

async function validateSeqRecipient(seqRecipient) {
  const addr = typeof seqRecipient === 'string' ? seqRecipient.trim() : '';
  if (!addr) throw Object.assign(new Error('seq_recipient required'), { badRequest: true });
  const v = await seqrpc('validateaddress', [addr]);
  const requireConfidential = SEQ?.require_confidential === true;
  if (!v || v.isvalid !== true || (requireConfidential && !isConfidentialValidation(v))) {
    throw Object.assign(new Error(
      !v || v.isvalid !== true
        ? 'invalid Sequentia recipient address'
        : 'seq_recipient must be a confidential Sequentia address'
    ), { badRequest: true });
  }
  return addr;
}

async function validateBtcDestination(btcDest) {
  const addr = typeof btcDest === 'string' ? btcDest.trim() : '';
  if (!addr) throw Object.assign(new Error('btc_dest required'), { badRequest: true });
  const v = await btcrpc('validateaddress', [addr]);
  if (!v || v.isvalid !== true) {
    throw Object.assign(new Error('invalid Bitcoin destination address'), { badRequest: true });
  }
  return addr;
}

// Query explicit SBTC balance from sequentiad without swallowing RPC errors.
// sequentiad getbalance positional params: [dummy, minconf, include_watchonly, avoid_reuse, assetlabel].
// Passing SEQ.sbtc_asset as assetlabel resolves both 64-hex ids and registered
// ticker labels into a scalar; if a node or mock returns an asset-keyed map
// instead, resolve hex id and dumpassetlabels in both directions.
async function sbtcBalance() {
  if (!SEQ || !SEQ.sbtc_asset) throw new Error('sbtc_asset is not configured');
  const bal = await seqrpc('getbalance', ['*', 0, false, false, SEQ.sbtc_asset]);
  if (typeof bal === 'number') {
    if (!Number.isFinite(bal)) throw new Error('getbalance returned a non-finite SBTC balance');
    return bal;
  }
  if (bal && typeof bal === 'object') {
    if (bal[SEQ.sbtc_asset] !== undefined) {
      const n = Number(bal[SEQ.sbtc_asset]);
      if (!Number.isFinite(n)) throw new Error('getbalance returned a non-finite SBTC balance');
      return n;
    }
    if (Object.keys(bal).length === 0) return 0;
    const labels = await seqrpc('dumpassetlabels', []);
    for (const [label, id] of Object.entries(labels || {})) {
      const raw = id === SEQ.sbtc_asset ? bal[label] : label === SEQ.sbtc_asset ? bal[id] : undefined;
      if (raw !== undefined) {
        const n = Number(raw);
        if (!Number.isFinite(n)) throw new Error('getbalance returned a non-finite labeled SBTC balance');
        return n;
      }
    }
    return 0;
  }
  throw new Error('unexpected getbalance response');
}

async function reservedPeginBalanceSats(excludeKey) {
  let total = 0;
  for (const k of Object.keys(STATE.done)) {
    if (k === excludeKey || !k.startsWith('btc:')) continue;
    const e = doneEntry(k);
    if (!e || (e.stage !== 'pending' && e.stage !== 'quarantined')) continue;
    if (!e.mint_txid) continue;
    const mintAtoms = Number(e.mint_atoms ?? 0);
    const fullAtoms = Number(e.sats ?? (mintAtoms > 0 ? mintAtoms : 0));
    const isLimiter = e.mint_kind === 'limiter' || (!e.mint_kind && LIMITER);
    if (isLimiter) {
      // A limiter spend consumes a non-wallet covenant input, so wallet getbalance
      // excludes mint_atoms while unconfirmed and includes only pre-existing float
      // (fullAtoms - mintAtoms) until the mint confirms.
      const fate = await limiterMintFate(e.mint_txid);
      if (fate === 'confirmed') {
        if (Number.isFinite(fullAtoms) && fullAtoms > 0) total += fullAtoms;
      } else if (fate === 'pending' || fate === 'unknown') {
        const claimedFloat = Math.max(0, (Number.isFinite(fullAtoms) ? fullAtoms : 0) - (Number.isFinite(mintAtoms) ? mintAtoms : 0));
        total += claimedFloat;
      }
    } else if (Number.isFinite(fullAtoms) && fullAtoms > 0) {
      // Wallet reissueasset immediately credits mint_atoms to getbalance alongside
      // any pre-existing float claimed by this deposit, so fullAtoms is reserved.
      total += fullAtoms;
    }
  }
  return total;
}

function isInvalidAddressError(e) {
  return /Invalid (?:Bitcoin )?address|Invalid destination/i.test(String(e?.message || ''));
}

// ---- PEG-IN: real BTC deposit -> reissue SBTC 1:1 -----------------------------
// A user asks for a deposit address bound to their validated Sequentia recipient. Repeated or
// concurrent requests for the same recipient coalesce onto and reuse its active deposit address so
// ranged multisig descriptor keypools cannot be exhausted; deposits are tracked per outpoint.
const INFLIGHT_PEGINS = new Map();

async function newPeginAddress(seqRecipient) {
  const raw = typeof seqRecipient === 'string' ? seqRecipient.trim() : '';
  if (!raw) throw Object.assign(new Error('seq_recipient required'), { badRequest: true });
  if (INFLIGHT_PEGINS.has(raw)) return INFLIGHT_PEGINS.get(raw);
  const task = (async () => {
    const cleanRecipient = await validateSeqRecipient(raw);
    for (const [existingAddr, info] of Object.entries(STATE.pegins)) {
      if (info && info.seq_recipient === cleanRecipient && !info.archived) {
        return existingAddr;
      }
    }
    const label = 'pegin:' + cleanRecipient;
    const addr = await btcrpc('getnewaddress', [label]);   // wallet is a descriptor wallet over multisig_desc
    STATE.pegins[addr] = { seq_recipient: cleanRecipient, created: Math.floor(Date.now() / 1000) };
    saveState();
    log('peg-in address', addr, '->', cleanRecipient);
    return addr;
  })();
  INFLIGHT_PEGINS.set(raw, task);
  try { return await task; }
  finally { INFLIGHT_PEGINS.delete(raw); }
}

// Enumerate peg-out SBTC UTXOs at STATE.pegouts addresses, including coins currently
// locked in sequentiad (`src/wallet/spend.cpp` skips locked coins in `listunspent`,
// whereas `getbalance` still counts them). Combining `listunspent` with
// `listlockunspent` + `gettransaction` ensures locked returns are never invisible.
async function listPegoutUtxos({ minConf = 0, includeUnsafe = true } = {}) {
  const addrs = Object.keys(STATE.pegouts);
  if (!addrs.length) return [];
  const utxos = await seqrpc('listunspent', [minConf, 9999999, addrs, includeUnsafe, { asset: SEQ.sbtc_asset }]);
  // A malformed result must never read as "no returns": that would under-earmark and free owed SBTC.
  if (!Array.isArray(utxos)) throw new Error('listunspent returned a non-array result');
  const result = [];
  const seen = new Set();
  for (const u of utxos) {
    if (!u || typeof u !== 'object') throw new Error('listunspent returned a malformed entry');
    if (u.asset !== SEQ.sbtc_asset || !STATE.pegouts[u.address]) continue;
    const k = `${u.txid}:${u.vout}`;
    if (seen.has(k)) continue;
    seen.add(k);
    result.push(u);
  }
  const locked = await seqrpc('listlockunspent', []);
  if (!Array.isArray(locked)) throw new Error('listlockunspent returned a non-array result');
  for (const op of locked) {
    if (!op || typeof op.txid !== 'string' || !op.txid || !Number.isInteger(op.vout) || op.vout < 0) {
      throw new Error('listlockunspent returned a malformed outpoint');
    }
    const k = `${op.txid}:${op.vout}`;
    if (seen.has(k)) continue;
    const tx = await seqrpc('gettransaction', [op.txid, true]);
    if (!tx || typeof tx !== 'object' || !Array.isArray(tx.details)) {
      throw new Error('gettransaction returned a malformed result for locked ' + k);
    }
    const conf = Number(tx.confirmations ?? 1);
    if (!Number.isFinite(conf)) throw new Error('gettransaction returned non-numeric confirmations for locked ' + k);
    if (conf < 0 || conf < minConf) continue;
    if (!includeUnsafe && (conf < 1 || tx.safe === false)) continue;
    const d = tx.details.find((x) => x && x.vout === op.vout && x.category === 'receive'
      && STATE.pegouts[x.address] && x.asset === SEQ.sbtc_asset);
    if (!d) continue;                                        // locked, but not one of our peg-out returns
    seen.add(k);
    result.push({ txid: op.txid, vout: op.vout, address: d.address, amount: d.amount, asset: d.asset, confirmations: conf });
  }
  return result;
}
// ---- fund-safety: SBTC owed to not-yet-released peg-outs ---------------------
// Peg-out RETURN addresses are getnewaddress in THIS Sequentia wallet (see newPegoutAddress), so a
// returned SBTC lands as an ordinary SPENDABLE wallet UTXO. Until scanPegouts has released the reserve
// BTC for it, that SBTC is OWED to the peg-out and MUST NOT be recycled as peg-in float: the peg-in
// credit does whole-wallet coin selection, and tick() runs scanPegins BEFORE scanPegouts, so an
// unguarded peg-in could spend a freshly-confirmed peg-out's return and silently drop the peg-out
// forever (that user loses their BTC). This enumerates those still-owed outpoints (+ their total sats)
// so scanPegins can BOTH exclude their value from the recyclable float AND lock them out of coin
// selection. Already-released returns are free float (recyclable) and are excluded here. If we cannot
// enumerate the returns we THROW — scanPegins then skips crediting this tick (fail closed) rather than
// risk raiding a peg-out. minconf 0 AND include_unsafe TRUE: earmark a return from the instant it lands
// on-chain, at ANY confirmation depth. A peg-out return is an incoming transfer from an external key, so
// while it is still 0-conf bitcoind flags it "unsafe" — and listunspent's DEFAULT include_unsafe OMITS
// unsafe outputs. With that default a still-0-conf return would be INVISIBLE here, hence neither locked
// nor float-excluded; it could then confirm mid-tick (the credit loop re-reads the wallet via getbalance
// as the Sequentia chain advances), become spendable-and-unlocked, and be cannibalized by a peg-in credit
// before scanPegouts ever releases it (that user loses their BTC). Enumerating unsafe outputs too closes
// that window: locking is by outpoint, so a lock taken at 0-conf persists when the return later confirms.
// Over-earmarking only ever over-mints float (still 1:1); under-earmarking is what loses funds.
let lastLockedPegoutOutpoints = [];
async function earmarkedPegoutUtxos() {
  const addrs = Object.keys(STATE.pegouts);
  if (!addrs.length) return { outpoints: [], sats: 0 };
  let utxos;
  // Enumerate both unlocked and already-locked peg-out returns at 0+ confirmations
  // (include_unsafe = true) so neither a 0-conf return nor a previously locked return
  // can ever be missed or unlocked into peg-in float before its BTC release confirms.
  try { utxos = await listPegoutUtxos({ minConf: 0, includeUnsafe: true }); }
  catch (e) { throw new Error('earmark scan failed (listunspent): ' + e.message); }
  const outpoints = [], seen = new Set();
  let sats = 0;
  for (const u of utxos) {
    if (u.asset !== SEQ.sbtc_asset) continue;
    if (!STATE.pegouts[u.address]) continue;                 // not one of our peg-out returns
    if (isCompleted(doneKey('seq', u.txid, u.vout))) continue; // confirmed BTC release -> free float, recyclable
    const k = u.txid + ':' + u.vout;
    if (seen.has(k)) continue;
    const s = strictSat(u.amount, 'peg-out return ' + k);   // throws: never earmark a coerced/short amount
    seen.add(k);
    outpoints.push({ txid: u.txid, vout: u.vout });
    sats += s;
  }
  return { outpoints, sats };
}

// Read-only peg-out liability view for GET /status. `earmarkedSats` is exactly what scanPegins locks and
// subtracts from the recyclable float (returns still held as wallet UTXOs). `unbackedSats` covers every
// other unreleased peg-out the done-set knows about (pending, broadcast, pinned or quarantined) whose
// return is no longer a wallet UTXO, so the total owed is never under-reported even if a return was
// spent before its BTC release. An amount that cannot be resolved throws: /status then reports null
// rather than a figure that might be short.
async function pegoutLiabilities() {
  const earmark = await earmarkedPegoutUtxos();
  const counted = new Set(earmark.outpoints.map((o) => o.txid + ':' + o.vout));
  let unbackedSats = 0, unbackedCount = 0;
  for (const key of Object.keys(STATE.done)) {
    const op = parseSeqDoneKey(key);
    if (!op) continue;
    const e = doneEntry(key);
    if (!e || e.stage === 'done') continue;
    if (counted.has(op.txid + ':' + op.vout)) continue;
    let sats;
    if (e.sats !== undefined) {
      sats = strictSats(e.sats, 'unreleased peg-out ' + key);
    } else {
      const tx = await seqrpc('gettransaction', [op.txid, true]);
      if (!tx || typeof tx !== 'object' || !Array.isArray(tx.details)) {
        throw new Error('gettransaction returned a malformed result for ' + key);
      }
      const d = tx.details.find((x) => x && x.vout === op.vout && x.category === 'receive'
        && x.asset === SEQ.sbtc_asset && STATE.pegouts[x.address]);
      if (!d) throw new Error('cannot resolve unreleased peg-out amount for ' + key);
      sats = strictSat(d.amount, 'unreleased peg-out ' + key);
    }
    unbackedSats += sats;
    unbackedCount++;
  }
  return { earmarkedSats: earmark.sats, earmarkedCount: earmark.outpoints.length, unbackedSats, unbackedCount };
}

// Lock every uncredited BTC deposit UTXO on bitcoind so peg-out `walletcreatefundedpsbt`
// coin selection can never spend a 0..5 conf (or unanchored/pending) deposit before
// `scanPegins` has credited its SBTC.
async function lockUncreditedBtcDeposits() {
  const peginAddrs = Object.keys(STATE.pegins);
  if (!peginAddrs.length) return [];
  await btcrpc('lockunspent', [true]);
  const allUtxos = await btcrpc('listunspent', [0, 9999999, peginAddrs, true]);
  const toLock = [];
  const seen = new Set();
  for (const u of allUtxos || []) {
    if (!STATE.pegins[u.address]) continue;
    if (isCompleted(doneKey('btc', u.txid, u.vout))) continue;
    const k = `${u.txid}:${u.vout}`;
    if (seen.has(k)) continue;
    seen.add(k);
    toLock.push({ txid: u.txid, vout: u.vout });
  }
  if (toLock.length) await btcrpc('lockunspent', [false, toLock]);
  return allUtxos || [];
}

// Discover BTC deposits across BOTH `listunspent` (refreshing uncredited deposit locks
// so locked UTXOs are never hidden) AND `listtransactions` (so even a deposit whose
// UTXO was already spent is still discovered and credited once confirmed).
async function discoverPeginDeposits(peginAddrs) {
  const byOutpoint = new Map();
  const record = (d) => {
    if (!d || !d.txid || d.vout === undefined || !STATE.pegins[d.address]) return;
    const k = `${d.txid}:${d.vout}`;
    const prev = byOutpoint.get(k);
    if (!prev) {
      byOutpoint.set(k, d);
    } else {
      const conf = (prev.confirmations !== undefined || d.confirmations !== undefined)
        ? Math.max(Number(prev.confirmations ?? 0), Number(d.confirmations ?? 0))
        : undefined;
      byOutpoint.set(k, { ...d, ...prev, ...(conf !== undefined ? { confirmations: conf } : {}) });
    }
  };

  const all = await lockUncreditedBtcDeposits();
  const unspent = all.filter((u) => u.confirmations === undefined || Number(u.confirmations) >= BTC_MIN_CONF);
  for (const u of unspent || []) record(u);

  const txs = await btcrpc('listtransactions', ['*', 10000, 0, true]);
  for (const t of txs || []) {
    if (!t || t.category !== 'receive' || !STATE.pegins[t.address]) continue;
    if (t.txid === undefined || t.vout === undefined) continue;
    if (!(Number(t.confirmations ?? 0) >= BTC_MIN_CONF)) continue;
    record({
      txid: t.txid,
      vout: t.vout,
      address: t.address,
      amount: t.amount,
      confirmations: t.confirmations,
      ...(t.blockhash ? { blockhash: t.blockhash } : {}),
    });
  }

  return [...byOutpoint.values()];
}
// ---- anchoring & Bitcoin deposit finality -----------------------------------
// Because disconnected Sequentia transactions can re-enter the mempool or be
// replayed across an anchor reorg, peg-ins require standard Bitcoin burial
// depth (btc.min_conf, default/floor 6 unless explicitly in regtest/test mode),
// active-chain block hash ancestry verification (`getblockhash(height) === blockhash`),
// AND a standing Sequentia anchor on that same active Bitcoin chain covering
// the deposit's block height.
async function anchorView() {
  try {
    const [a, tip] = await Promise.all([seqrpc('getanchorstatus', []), btcrpc('getblockcount', [])]);
    if (!a || a.anchorstatus !== 'ok') return { ok: false, reason: 'anchor status ' + (a && a.anchorstatus) };
    if (a.validateanchor === false) return { ok: false, reason: 'node does not validate Bitcoin anchors' };
    const anchorHeight = Number(a.anchorheight);
    const tipHeight = Number(tip);
    if (!Number.isInteger(anchorHeight) || anchorHeight < 0 || !Number.isInteger(tipHeight) || tipHeight < 0) {
      return { ok: false, reason: 'invalid anchor or tip height' };
    }
    if (a.anchorhash) {
      const hdr = await btcrpc('getblockheader', [a.anchorhash]);
      if (!hdr || !(Number(hdr.confirmations) >= 1) || (hdr.height !== undefined && Number(hdr.height) !== anchorHeight)) {
        return { ok: false, reason: 'anchor block ' + a.anchorhash + ' not on Bitcoin active chain' };
      }
      const canonical = await btcrpc('getblockhash', [anchorHeight]);
      if (canonical !== a.anchorhash) {
        return { ok: false, reason: 'anchor hash mismatch at height ' + anchorHeight };
      }
    }
    return { ok: true, anchorHeight, anchorHash: a.anchorhash || null, tip: tipHeight };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}
function anchorCovers(view, u) {
  if (!view || !view.ok) return false; // cannot tell: never credit on a guess
  const conf = Number(u.confirmations ?? 0);
  if (conf < 1) return false;
  const depositHeight = view.tip - conf + 1;
  return view.anchorHeight >= depositHeight;
}
async function depositIsFinal(view, u) {
  if (!anchorCovers(view, u)) return { ok: false, reason: 'anchor does not cover deposit' };
  const conf = Number(u.confirmations ?? 0);
  if (!(conf >= BTC_MIN_CONF)) return { ok: false, reason: `deposit has ${conf} of ${BTC_MIN_CONF} confirmations` };
  try {
    const tx = await btcrpc('gettransaction', [u.txid]);
    if (!tx || !tx.blockhash) return { ok: false, reason: 'deposit not in a Bitcoin block' };
    if (tx.confirmations !== undefined && !(Number(tx.confirmations) >= BTC_MIN_CONF)) {
      return { ok: false, reason: `deposit transaction has ${tx.confirmations} of ${BTC_MIN_CONF} confirmations` };
    }
    const hdr = await btcrpc('getblockheader', [tx.blockhash]);
    const hdrConf = Number(hdr && hdr.confirmations);
    const height = hdr && hdr.height;
    if (!hdr || !Number.isInteger(height) || height < 0 || !(hdrConf >= BTC_MIN_CONF)) {
      return { ok: false, reason: 'deposit block not buried on Bitcoin active chain' };
    }
    const canonicalHash = await btcrpc('getblockhash', [height]);
    if (canonicalHash !== tx.blockhash) {
      return { ok: false, reason: `deposit block ${tx.blockhash} not on active chain at height ${height}` };
    }
    if (height > view.anchorHeight) {
      return { ok: false, reason: `anchor height ${view.anchorHeight} below deposit height ${height}` };
    }
    if (view.anchorHash) {
      const canonicalAnchor = await btcrpc('getblockhash', [view.anchorHeight]);
      if (canonicalAnchor !== view.anchorHash) {
        return { ok: false, reason: 'Sequentia anchor moved off Bitcoin active chain' };
      }
    }
    return { ok: true, blockhash: tx.blockhash, height };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

function parseBtcDoneKey(key) {
  const parts = key.split(':');
  if (parts.length !== 3 || parts[0] !== 'btc') return null;
  const vout = Number(parts[2]);
  return Number.isInteger(vout) && vout >= 0 ? { txid: parts[1], vout } : null;
}

function triggerMintHalt(alarm) {
  if (!STATE.mint_halt) {
    STATE.mint_halt = { ...alarm, detected_at: Math.floor(Date.now() / 1000) };
    saveState();
  }
  err(
    'CRITICAL ALARM [MINT HALT]: credited deposit reorg detected —',
    STATE.mint_halt.reason,
    '| key:', STATE.mint_halt.key,
    '| credit_txid:', STATE.mint_halt.credit_txid,
    '| ALL FURTHER PEG-IN MINTING/CREDITING IS HALTED FOR OPERATOR INTERVENTION'
  );
  return STATE.mint_halt;
}

// Re-check completed BTC peg-in deposits against Bitcoin's active chain.
// Entries are grouped by unique txid (one gettransaction per txid) and marked
// `reorg_final: true` once verified on the active chain at >= REORG_FINAL_DEPTH
// confirmations so old deposits are not re-queried on future ticks. While the
// Bitcoin node is in IBD, catching up / reindexing below a deposit's recorded
// height, or rescanning the wallet, minting pauses for the tick without
// persisting a permanent STATE.mint_halt. On a synced, non-rescanning node,
// unambiguous reorg/conflict evidence persists STATE.mint_halt and logs a
// critical alarm so all further peg-in minting/crediting halts for operator
// intervention. Unexpected RPC errors are logged and re-thrown (fail closed).
async function checkCreditedDepositsForReorg() {
  if (STATE.mint_halt) {
    err(
      'CRITICAL ALARM [MINT HALT]: minting remains halted due to credited deposit reorg —',
      STATE.mint_halt.reason,
      '| key:', STATE.mint_halt.key,
      '| credit_txid:', STATE.mint_halt.credit_txid
    );
    return { ok: false, halted: true, alarm: STATE.mint_halt };
  }

  // Group unchecked completed BTC peg-in entries by unique txid.
  const byTxid = new Map();
  let maxRecordedHeight = -1;
  let maxHeightKey = null;
  for (const key of Object.keys(STATE.done)) {
    const op = parseBtcDoneKey(key);
    if (!op) continue;
    const e = doneEntry(key);
    if (!e || e.stage !== 'done' || e.reorg_final === true) continue;
    let group = byTxid.get(op.txid);
    if (!group) { group = []; byTxid.set(op.txid, group); }
    group.push({ key, op, entry: e });
    if (Number.isInteger(e.deposit_height) && e.deposit_height > maxRecordedHeight) {
      maxRecordedHeight = e.deposit_height;
      maxHeightKey = key;
    }
  }

  if (byTxid.size === 0) {
    return { ok: true, halted: false, checked: 0 };
  }

  // Verify the Bitcoin node is synced and the wallet is not mid-rescan before
  // interpreting missing/unconfirmed deposits as a permanent reorg halt.
  let chainInfo;
  try {
    chainInfo = await btcrpc('getblockchaininfo', []);
  } catch (rpcErr) {
    err('CRITICAL: failed to query Bitcoin blockchain info for credited deposit check:', rpcErr.message);
    throw rpcErr;
  }
  const nodeBlocks = Number(chainInfo?.blocks);
  const nodeHeaders = chainInfo?.headers !== undefined ? Number(chainInfo.headers) : null;
  if (!chainInfo || chainInfo.initialblockdownload === true || !Number.isInteger(nodeBlocks) || nodeBlocks < 0) {
    err('WARNING: Bitcoin node is in initial block download or syncing; pausing peg-in minting/crediting this tick without persisting mint_halt');
    return { ok: false, halted: false, paused: true, reason: 'Bitcoin node in initial block download' };
  }
  if (nodeHeaders !== null && Number.isInteger(nodeHeaders) && nodeBlocks < nodeHeaders) {
    err('WARNING: Bitcoin node blocks (' + nodeBlocks + ') lag headers (' + nodeHeaders + '); pausing peg-in minting/crediting this tick without persisting mint_halt');
    return { ok: false, halted: false, paused: true, reason: `Bitcoin node syncing (${nodeBlocks}/${nodeHeaders})` };
  }
  if (maxRecordedHeight >= 0 && nodeBlocks < maxRecordedHeight) {
    err('WARNING: Bitcoin node height', nodeBlocks, 'is below credited deposit', maxHeightKey, 'height', maxRecordedHeight, '(reindexing/syncing); pausing peg-in minting/crediting this tick without persisting mint_halt');
    return { ok: false, halted: false, paused: true, reason: `Bitcoin node height ${nodeBlocks} below credited deposit height ${maxRecordedHeight}` };
  }

  let walletInfo;
  try {
    walletInfo = await btcrpc('getwalletinfo', []);
  } catch (rpcErr) {
    err('CRITICAL: failed to query Bitcoin wallet info for credited deposit check:', rpcErr.message);
    throw rpcErr;
  }
  if (walletInfo && walletInfo.scanning && walletInfo.scanning !== false) {
    err('WARNING: Bitcoin wallet is rescanning; pausing peg-in minting/crediting this tick without persisting mint_halt');
    return { ok: false, halted: false, paused: true, reason: 'Bitcoin wallet rescanning' };
  }

  const verifiedBlocks = new Map();
  let checked = 0;
  let stateDirty = false;
  const ensureMutableDoneEntry = (key, e) => {
    const raw = STATE.done[key];
    if (raw && typeof raw === 'object') return raw;
    const obj = { stage: 'done', txid: String(e.txid), at: e.at ?? Math.floor(Date.now() / 1000) };
    STATE.done[key] = obj;
    return obj;
  };

  for (const [txid, items] of byTxid.entries()) {
    const primary = items[0];
    checked += items.length;

    let tx;
    try {
      tx = await btcrpc('gettransaction', [txid]);
    } catch (rpcErr) {
      if (/Invalid or non-wallet transaction id/i.test(rpcErr.message)) {
        const alarm = triggerMintHalt({
          key: primary.key,
          deposit_txid: txid,
          deposit_vout: primary.op.vout,
          credit_txid: primary.entry.txid,
          reason: `credited deposit ${primary.key} is no longer present in Bitcoin wallet on synced node`,
        });
        return { ok: false, halted: true, alarm };
      }
      err('CRITICAL: failed to verify credited deposit', primary.key, 'against Bitcoin:', rpcErr.message);
      throw rpcErr;
    }

    const conf = Number(tx?.confirmations ?? NaN);
    if (!tx || !Number.isFinite(conf) || conf < 0) {
      const alarm = triggerMintHalt({
        key: primary.key,
        deposit_txid: txid,
        deposit_vout: primary.op.vout,
        credit_txid: primary.entry.txid,
        reason: `credited deposit ${primary.key} was conflicted or removed in a Bitcoin reorganization (confirmations=${tx?.confirmations})`,
      });
      return { ok: false, halted: true, alarm };
    }
    if (conf < 1 || !tx.blockhash) {
      const alarm = triggerMintHalt({
        key: primary.key,
        deposit_txid: txid,
        deposit_vout: primary.op.vout,
        credit_txid: primary.entry.txid,
        reason: `credited deposit ${primary.key} lost Bitcoin block confirmation on synced node (confirmations=${conf})`,
      });
      return { ok: false, halted: true, alarm };
    }

    let blockStatus = verifiedBlocks.get(tx.blockhash);
    if (!blockStatus) {
      let hdr;
      try {
        hdr = await btcrpc('getblockheader', [tx.blockhash]);
      } catch (rpcErr) {
        if (/Block not found/i.test(rpcErr.message)) {
          blockStatus = { ok: false, reason: `credited deposit ${primary.key} block ${tx.blockhash} not found on Bitcoin node` };
          verifiedBlocks.set(tx.blockhash, blockStatus);
        } else {
          err('CRITICAL: failed to verify credited deposit block header', tx.blockhash, 'for', primary.key + ':', rpcErr.message);
          throw rpcErr;
        }
      }
      if (!blockStatus) {
        const hdrConf = Number(hdr?.confirmations ?? NaN);
        if (!hdr || !Number.isFinite(hdrConf) || hdrConf < 1 || !Number.isInteger(hdr.height) || hdr.height < 0) {
          blockStatus = { ok: false, reason: `credited deposit ${primary.key} block ${tx.blockhash} is off Bitcoin active chain (confirmations=${hdr?.confirmations})` };
        } else {
          let canonical;
          try {
            canonical = await btcrpc('getblockhash', [hdr.height]);
          } catch (rpcErr) {
            err('CRITICAL: failed to verify canonical Bitcoin block hash at height', hdr.height, 'for', primary.key + ':', rpcErr.message);
            throw rpcErr;
          }
          if (canonical !== tx.blockhash) {
            blockStatus = { ok: false, reason: `credited deposit ${primary.key} block ${tx.blockhash} was replaced by ${canonical} at height ${hdr.height}` };
          } else {
            blockStatus = { ok: true, height: hdr.height, confirmations: hdrConf };
          }
        }
        verifiedBlocks.set(tx.blockhash, blockStatus);
      }
    }

    if (!blockStatus.ok) {
      const alarm = triggerMintHalt({
        key: primary.key,
        deposit_txid: txid,
        deposit_vout: primary.op.vout,
        credit_txid: primary.entry.txid,
        reason: blockStatus.reason,
      });
      return { ok: false, halted: true, alarm };
    }

    const deeplyBuried = conf >= REORG_FINAL_DEPTH && blockStatus.confirmations >= REORG_FINAL_DEPTH;
    for (const { key, entry } of items) {
      if (entry.deposit_blockhash && tx.blockhash !== entry.deposit_blockhash) {
        err(
          'WARNING: credited deposit', key,
          're-mined after Bitcoin reorganization from block', entry.deposit_blockhash,
          'to', tx.blockhash, '(still confirmed on active chain, confirmations=' + conf + ')'
        );
        const obj = ensureMutableDoneEntry(key, entry);
        obj.deposit_blockhash = tx.blockhash;
        obj.deposit_height = blockStatus.height;
        stateDirty = true;
      }
      if (deeplyBuried) {
        const obj = ensureMutableDoneEntry(key, entry);
        obj.deposit_blockhash = tx.blockhash;
        obj.deposit_height = blockStatus.height;
        obj.reorg_final = true;
        stateDirty = true;
      }
    }
  }

  if (stateDirty) saveState();
  return { ok: true, halted: false, checked };
}

async function scanPegins() {
  if (STATE.mint_halt) {
    err(
      'CRITICAL ALARM [MINT HALT]: refusing peg-in minting/crediting —',
      STATE.mint_halt.reason,
      '| key:', STATE.mint_halt.key,
      '| credit_txid:', STATE.mint_halt.credit_txid
    );
    return;
  }
  if (VERIFY_CREDITED_DEPOSITS) {
    const reorgCheck = await checkCreditedDepositsForReorg();
    if (!reorgCheck.ok) return;
  }

  // Discover confirmed deposits across unspent outputs and wallet receive history.
  const peginAddrs = Object.keys(STATE.pegins);
  if (!peginAddrs.length) return;
  const utxos = await discoverPeginDeposits(peginAddrs);
  const anchor = REQUIRE_ANCHOR ? await anchorView() : null;

  // FUND-SAFETY (a peg-in must NEVER cannibalize a peg-out): the SBTC still owed to not-yet-confirmed
  // peg-outs is earmarked (locked out of coin selection + subtracted from recyclable float) IMMEDIATELY
  // BEFORE EACH credit's send, inside the loop — NOT once here.

  for (const u of utxos || []) {
    const key = doneKey('btc', u.txid, u.vout);
    if (isCompleted(key) || isQuarantined(key)) continue; // already credited or quarantined
    const bind = STATE.pegins[u.address];
    if (!bind) continue;                                 // not a peg-in address (change/other)
    const sats = sat(u.amount);
    if (sats <= 0) continue;
    let depositChainInfo = null;
    if (REQUIRE_ANCHOR) {
      const fin = await depositIsFinal(anchor, u);
      if (!fin.ok) continue;                             // not yet final/anchored on active chain
      depositChainInfo = { deposit_blockhash: fin.blockhash, deposit_height: fin.height };
    } else if (u.confirmations !== undefined && !(Number(u.confirmations) >= BTC_MIN_CONF)) {
      continue;
    }
    const need = Number(btcAmt(sats));

    // A pending sentinel means a prior attempt started (or crashed) mid-credit. Reconcile it against the
    // chain before doing anything irreversible — NEVER blind-retry (would mint unbacked SBTC).
    const pending = doneEntry(key);
    const isLimiterPending = !!(pending && pending.mint_txid && (pending.mint_kind === 'limiter' || (!pending.mint_kind && LIMITER)));
    if (isLimiterPending) {
      // A mint through the limiter for this credit was broadcast. Its SBTC is
      // spendable once it confirms (a transaction with an input not the
      // wallet's own is not trusted before that); until then the credit waits,
      // and it is never minted twice. A mint the chain provably never took is
      // dropped, and the credit starts again from the same limiter coin, so
      // two mints for it can never both land.
      const m = await limiterMintFate(pending.mint_txid);
      if (m === 'pending' || m === 'unknown') continue;
      if (m === 'absent') { clearSentinel(key); log('PEG-IN', key, 'limiter mint', pending.mint_txid, 'never landed; it is minted again'); continue; }
      const v = await verifyPeginCredit(key, pending);
      if (v.status === 'confirmed') { markDone(key, v.txid, depositChainInfo || {}); log('PEG-IN reconciled', key, 'already credited tx', v.txid); continue; }
      if (v.status !== 'absent')    { err('PEG-IN reconcile inconclusive for', key, '-', v.reason, '(leaving pending, no retry)'); continue; }
      // Minted and confirmed, not yet sent: the send below delivers the already-minted SBTC.
    } else if (pending && pending.mint_txid) {
      // Bare reissueasset already minted for this deposit, but delivery failed before sendtoaddress
      // completed. Verify credit absence and retry delivery ONLY — never clear mint_txid or re-mint.
      const v = await verifyPeginCredit(key, pending);
      if (v.status === 'confirmed') { markDone(key, v.txid, depositChainInfo || {}); log('PEG-IN reconciled', key, 'already credited tx', v.txid); continue; }
      if (v.status !== 'absent')    { err('PEG-IN reconcile inconclusive for', key, '-', v.reason, '(leaving pending, no retry)'); continue; }
    } else if (pending) {
      const v = await verifyPeginCredit(key, pending);
      if (v.status === 'confirmed') { markDone(key, v.txid, depositChainInfo || {}); log('PEG-IN reconciled', key, 'already credited tx', v.txid); continue; }
      if (v.status !== 'absent')    { err('PEG-IN reconcile inconclusive for', key, '-', v.reason, '(leaving pending, no retry)'); continue; }
      clearSentinel(key);                                // positively never minted or broadcast -> safe to retry
    }

    try {
      markPending(key, { sats: String(sats) });            // preserves any existing mint_txid & sats
      // Re-earmark + re-lock owed peg-out returns HERE, right before this credit's coin selection.
      // Unlock prior bridge locks FIRST so sequentiad's listunspent (which skips locked coins)
      // enumerates every still-owed return on the 2nd..Nth credit too, then immediately re-lock them.
      let earmark = { outpoints: [], sats: 0 };
      if (Object.keys(STATE.pegouts).length) {
        await seqrpc('lockunspent', [true]);
        try {
          earmark = await earmarkedPegoutUtxos();
        } catch (earmarkErr) {
          if (lastLockedPegoutOutpoints.length) {
            await seqrpc('lockunspent', [false, lastLockedPegoutOutpoints]).catch(() => {});
          }
          throw earmarkErr;
        }
        lastLockedPegoutOutpoints = earmark.outpoints;
        if (earmark.outpoints.length) await seqrpc('lockunspent', [false, earmark.outpoints]);
      }
      const cur = doneEntry(key);
      if (!cur?.mint_txid) {
        // Query explicit SBTC balance without swallowing RPC errors: if getbalance fails, abort
        // this tick fail-closed rather than assuming held = 0 and over-minting.
        const held = await sbtcBalance();
        const reservedOtherSats = await reservedPeginBalanceSats(key);
        const freeFloat = Math.max(0, held - (earmark.sats + reservedOtherSats) / 1e8);
        const shortfall = need - freeFloat;
        const shortfallAtoms = Math.round(shortfall * 1e8);
        if (shortfallAtoms > 0 && LIMITER) {
          const minted = await limiterMint(shortfallAtoms, key);
          log('PEG-IN', key, 'minted', btcAmt(shortfallAtoms), 'SBTC through the mint limiter, tx', minted, '- credited once it confirms');
          continue;
        }
        if (shortfallAtoms > 0) {
          const reissueRes = await seqrpc('reissueasset', [SEQ.sbtc_asset, Number(btcAmt(shortfallAtoms)), SEQ.fee_asset]);
          const mintTxid = typeof reissueRes === 'string' ? reissueRes : reissueRes?.txid;
          if (!mintTxid) throw new Error('reissueasset returned no txid');
          markPending(key, { sats: String(sats), mint_txid: String(mintTxid), mint_atoms: String(shortfallAtoms), mint_kind: 'reissue' });
        }
      }
      // Stamp the deposit outpoint as the send's wallet comment so an ambiguous failure (tx relayed,
      // response lost) is reconciled by comment instead of re-sent.
      const sendTxid = await seqrpc('sendtoaddress',
        [bind.seq_recipient, need, PEGIN_MARKER(key), '', false, true, null, 'unset', false, SEQ.sbtc_asset, true, null, SEQ.fee_asset]);
      markDone(key, sendTxid, depositChainInfo || {});
      // Unlock this deposit's BTC UTXO on bitcoind now that its SBTC credit is done, so it joins spendable reserve.
      try { await btcrpc('lockunspent', [true, [{ txid: u.txid, vout: u.vout }]]); } catch (e) { err('PEG-IN btc unlock note:', e.message); }
      log('PEG-IN', u.txid + ':' + u.vout, btcAmt(sats), 'BTC ->', sats, 'SBTC to', bind.seq_recipient, 'tx', sendTxid);
    } catch (e) {
      if (e.waiting && !doneEntry(key)?.mint_txid) { clearSentinel(key); log('PEG-IN', key, 'waits:', e.message); continue; }
      const cur = doneEntry(key);
      if (cur?.mint_txid && (cur.mint_kind === 'limiter' || (!cur.mint_kind && LIMITER))) {
        // A limiter mint whose broadcast or post-confirm delivery errored: check if credit already broadcast,
        // otherwise preserve mint_txid so next scan reconciles without minting again.
        const v = await verifyPeginCredit(key, cur);
        if (v.status === 'confirmed') { markDone(key, v.txid, depositChainInfo || {}); err('PEG-IN', key, 'RPC errored but credit DID broadcast — recorded tx', v.txid); continue; }
        if (v.status === 'absent' && isInvalidAddressError(e)) {
          markQuarantined(key, e.message);
          err('PEG-IN', key, 'invalid recipient after limiter mint — quarantined:', e.message);
          continue;
        }
        err('PEG-IN', key, 'limiter mint', cur.mint_txid, 'pending delivery/reconcile -', e.message, '(kept; resolved next scan)');
        continue;
      }
      // Ambiguous: the send may already have broadcast. Do NOT delete the sentinel blindly — verify.
      const v = await verifyPeginCredit(key, cur);
      if (v.status === 'confirmed') {
        markDone(key, v.txid, depositChainInfo || {});
        err('PEG-IN', key, 'RPC errored but credit DID broadcast — recorded tx', v.txid);
      } else if (cur?.mint_txid) {
        if (v.status === 'absent' && isInvalidAddressError(e)) {
          markQuarantined(key, e.message);
          err('PEG-IN', key, 'invalid recipient after mint — quarantined:', e.message);
        } else {
          err('PEG-IN', key, 'delivery failed after mint', cur.mint_txid, '- keeping mint_txid for delivery retry -', e.message);
        }
      } else if (v.status === 'absent') {
        if (isInvalidAddressError(e)) {
          markQuarantined(key, e.message);
          err('PEG-IN', key, 'invalid recipient — quarantined:', e.message);
        } else {
          clearSentinel(key);
          err('PEG-IN credit failed (not broadcast) for', key, '- will retry -', e.message);
        }
      } else {
        err('PEG-IN credit AMBIGUOUS for', key, '- keeping sentinel, NO retry until verified -', e.message, '/', v.reason);
      }
    }
  }
}

// ---- PEG-OUT: SBTC returned -> release reserve BTC 1:1 ------------------------
// A user asks for a fresh Sequentia address bound to their validated Bitcoin destination. When SBTC
// lands there (in an explicitly finalized Sequentia block whose Bitcoin anchor is buried to
// btc.release_min_anchor_depth, >= btc.min_conf), we release reserve BTC (minus the Bitcoin fee) and
// track the transaction in 'broadcast' until confirmed on Bitcoin before marking 'done' and recycling
// the returned SBTC float.
async function newPegoutAddress(btcDest) {
  const cleanDest = await validateBtcDestination(btcDest);
  const addr = await seqrpc('getnewaddress', ['pegout:' + cleanDest]);
  STATE.pegouts[addr] = { btc_dest: cleanDest, created: Math.floor(Date.now() / 1000) };
  saveState();
  log('peg-out address', addr, '->', cleanDest);
  return addr;
}
// Why a release waits for explicit finality. A release is an irreversible Bitcoin
// transaction: once broadcast it stays valid whatever happens to Sequentia.
// Per Sequentia's activated PoS finality rules, value release requires ALL FIVE
// explicit finality fields together on the return's block header:
//  - `posfinal === true`
//  - `anchordepth >= minDepth` (positive safe integer)
//  - `anchorstatus === 'standing'`
//  - `chain_operational === true`
//  - `unresolvedconflict === false`
// alongside an active-chain Bitcoin anchor (`getblockhash(height) === anchorhash`)
// buried to `minDepth = max(btc.min_conf, btc.release_min_anchor_depth)`. Missing
// finality fields fail closed with a warning.
async function returnIsFinal(view, txid) {
  if (!view || !view.ok) return { ok: false, reason: 'anchor ' + (view ? view.reason : 'unread') };
  try {
    const tx = await seqrpc('gettransaction', [txid]);
    if (!tx || !tx.blockhash || Number(tx.confirmations ?? 0) < 1) {
      return { ok: false, reason: 'return not in an active-chain block' };
    }
    const hdr = await seqrpc('getblockheader', [tx.blockhash]);
    if (!hdr || !(Number(hdr.confirmations) >= 1)) return { ok: false, reason: 'return block not on the active chain' };
    if (!hdr.anchorhash) return { ok: false, reason: 'return block reports no anchor' };

    const hasAllFinalityFields =
      typeof hdr.posfinal === 'boolean' &&
      Number.isSafeInteger(hdr.anchordepth) &&
      typeof hdr.anchorstatus === 'string' &&
      typeof hdr.chain_operational === 'boolean' &&
      typeof hdr.unresolvedconflict === 'boolean';
    if (!hasAllFinalityFields) {
      err('PEG-OUT finality warning: block', tx.blockhash, 'lacks explicit finality fields (posfinal, anchordepth, anchorstatus, chain_operational, unresolvedconflict); holding release');
      return { ok: false, reason: 'return block lacks explicit Sequentia finality fields' };
    }
    const minDepth = Math.max(1, BTC_MIN_CONF, RELEASE_MIN_ANCHOR_DEPTH);
    if (hdr.posfinal !== true) return { ok: false, reason: 'return block is not posfinal' };
    if (hdr.unresolvedconflict !== false) return { ok: false, reason: 'return block has an unresolved finality conflict' };
    if (hdr.chain_operational !== true) return { ok: false, reason: 'Sequentia chain is not operational' };
    if (hdr.anchorstatus !== 'standing') return { ok: false, reason: 'return block anchor status is ' + hdr.anchorstatus };
    if (hdr.anchordepth < minDepth) {
      return { ok: false, reason: 'return block anchordepth ' + hdr.anchordepth + ' below ' + minDepth };
    }

    const anchor = await btcrpc('getblockheader', [hdr.anchorhash]);
    const anchorConf = Number(anchor && anchor.confirmations);
    if (!anchor || !Number.isFinite(anchorConf) || !(anchorConf >= minDepth)) {
      return { ok: false, reason: 'anchor ' + hdr.anchorhash + ' has ' + anchorConf + ' of ' + minDepth + ' confirmations' };
    }
    if (hdr.anchorheight !== undefined && anchor.height !== undefined && Number(anchor.height) !== Number(hdr.anchorheight)) {
      return { ok: false, reason: 'return block anchor height mismatches Bitcoin header height' };
    }
    if (!Number.isInteger(anchor.height) || anchor.height < 0) {
      return { ok: false, reason: 'Bitcoin anchor header lacks a valid height' };
    }
    const canonicalHash = await btcrpc('getblockhash', [anchor.height]);
    if (canonicalHash !== hdr.anchorhash) {
      return { ok: false, reason: 'anchor ' + hdr.anchorhash + ' is not on Bitcoin active chain' };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

function parseSeqDoneKey(key) {
  const parts = key.split(':');
  if (parts.length !== 3 || parts[0] !== 'seq') return null;
  const vout = Number(parts[2]);
  return Number.isInteger(vout) && vout >= 0 ? { txid: parts[1], vout } : null;
}

async function unlockCompletedPegoutReturn(key) {
  const op = parseSeqDoneKey(key);
  if (!op) return;
  try {
    await seqrpc('lockunspent', [true, [op]]);
    lastLockedPegoutOutpoints = lastLockedPegoutOutpoints.filter((x) => !(x.txid === op.txid && x.vout === op.vout));
  } catch (e) {
    err('PEG-OUT seq unlock note:', e.message);
  }
}

// Advance all saved 'pending' and 'broadcast' peg-out entries directly from STATE.done
// on every tick, independent of `listunspent` (which omits locked returns in sequentiad).
async function advanceInFlightPegouts() {
  for (const key of Object.keys(STATE.done)) {
    if (!key.startsWith('seq:')) continue;
    const existing = doneEntry(key);
    if (!existing || (existing.stage !== 'pending' && existing.stage !== 'broadcast')) continue;
    if (existing.pinned_blocked) continue;
    const v = await verifyPegoutRelease(key, existing);
    if (v.status === 'confirmed') {
      markDone(key, v.txid);
      await unlockCompletedPegoutReturn(key);
      log('PEG-OUT confirmed', key, 'tx', v.txid);
    } else if (v.status === 'broadcast') {
      if (existing.stage !== 'broadcast') markBroadcast(key, v.txid, { inputs: existing.inputs });
    } else if (v.status === 'absent') {
      if (existing.stage === 'broadcast' || existing.pinned_inputs) {
        // Evicted/missing broadcast release: NEVER clear to unrestricted coin selection,
        // which could select disjoint reserve UTXOs and double-pay if the first tx still
        // propagates. Pin the exact original inputs for conflict-coupled replacement only.
        const pinned = existing.pinned_inputs ?? existing.inputs;
        if (!Array.isArray(pinned) || !pinned.length) {
          err('PEG-OUT', key, 'broadcast release missing without recorded inputs — holding for operator');
        } else {
          markPending(key, { pinned_inputs: pinned });
          log('PEG-OUT', key, 'broadcast tx', existing.txid, 'absent from wallet/mempool — pinned exact inputs for conflict-coupled replacement');
        }
      } else {
        clearSentinel(key);
      }
    } else {
      err('PEG-OUT reconcile inconclusive for', key, '-', v.reason, '(leaving', existing.stage + ', no retry)');
    }
  }
}

async function scanPegouts() {
  // Always advance saved in-flight ('pending' / 'broadcast') peg-outs first, even if
  // the returned SBTC output is locked in sequentiad and omitted from listunspent.
  await advanceInFlightPegouts();

  const addrs = Object.keys(STATE.pegouts);
  if (!addrs.length) return;
  // Confirmed SBTC UTXOs at our peg-out addresses (including returns locked by scanPegins).
  const utxos = await listPegoutUtxos({ minConf: SEQ_MIN_CONF, includeUnsafe: false });
  let anchor = null;
  let anchorRead = false;
  const getAnchor = async () => {
    if (!anchorRead) { anchor = await anchorView(); anchorRead = true; }
    return anchor;
  };
  for (const u of utxos || []) {
    if (u.asset !== SEQ.sbtc_asset) continue;
    const key = doneKey('seq', u.txid, u.vout);
    if (isCompleted(key) || isQuarantined(key)) continue;
    const bind = STATE.pegouts[u.address];
    if (!bind) continue;
    const sats = sat(u.amount);
    if (sats <= 0) continue;

    const existing = doneEntry(key);
    if (existing) {
      if (existing.stage === 'broadcast' || existing.pinned_blocked) continue;
      // An inconclusive pending entry (or pinned replacement) was already reconciled by advanceInFlightPegouts.
      if (existing.stage === 'pending' && !existing.pinned_inputs) continue;
    }

    // Quarantine sub-minimum / dust returns terminally before finality or PSBT RPCs so dust outputs
    // cannot trigger an infinite 15s retry loop.
    if (sats < MIN_PEGOUT_SATS) {
      markQuarantined(key, `peg-out amount ${sats} sats is below min_pegout_sats (${MIN_PEGOUT_SATS})`, { sats });
      err('PEG-OUT quarantined', key, '-', sats, 'sats below min_pegout_sats', MIN_PEGOUT_SATS);
      continue;
    }

    if (REQUIRE_ANCHOR) {
      const fin = await returnIsFinal(await getAnchor(), u.txid);
      if (!fin.ok) continue;                             // not yet: the next scan looks again
    }

    const pinnedInputs = doneEntry(key)?.pinned_inputs ?? null;

    try {
      markPending(key);
      // Lock any uncredited BTC deposits on bitcoind right before coin selection so
      // walletcreatefundedpsbt can never spend a <min_conf (or uncredited) deposit.
      if (Object.keys(STATE.pegins).length) {
        await lockUncreditedBtcDeposits();
      }
      const psbtInputs = pinnedInputs ? pinnedInputs.map((i) => ({ txid: i.txid, vout: i.vout })) : [];
      const psbtOpts = {
        subtractFeeFromOutputs: [0],
        changeAddress: BTC.change_addr,
        replaceable: true,
        ...(pinnedInputs ? { add_inputs: false } : {}),
        ...(BTC.fee_sat_vb ? { fee_rate: BTC.fee_sat_vb } : {}),
      };
      const funded = await btcrpc('walletcreatefundedpsbt',
        [psbtInputs, [{ [bind.btc_dest]: Number(btcAmt(sats)) }], 0, psbtOpts]);
      const processed = await btcrpc('walletprocesspsbt', [funded.psbt]);
      const fin = await btcrpc('finalizepsbt', [processed.psbt]);
      if (!fin.complete) throw new Error('reserve release PSBT not fully signed (need more operator co-signers)');
      // Record the finalized txid + the reserve inputs it spends BEFORE broadcasting, so an ambiguous
      // sendrawtransaction (tx relayed, response lost) — or a crash right after — is reconciled against
      // the chain and never re-sent.
      const decoded = await btcrpc('decoderawtransaction', [fin.hex]);
      const inputs = (decoded.vin || []).map((v) => ({ txid: v.txid, vout: v.vout }));
      if (pinnedInputs) {
        const want = new Set(pinnedInputs.map((i) => `${i.txid}:${i.vout}`));
        const got = new Set(inputs.map((i) => `${i.txid}:${i.vout}`));
        if (got.size !== want.size || [...want].some((op) => !got.has(op))) {
          throw Object.assign(
            new Error('evicted release rebuild did not preserve exact pinned reserve inputs; refusing broadcast'),
            { pinBlocked: true }
          );
        }
      }
      markPending(key, { txid: decoded.txid, inputs });
      const releaseTxid = await btcrpc('sendrawtransaction', [fin.hex]);
      // Track in 'broadcast' state until confirmed on Bitcoin: returned SBTC remains earmarked (not
      // recycled into peg-in float) while the Bitcoin release transaction is still 0-conf.
      markBroadcast(key, releaseTxid, { inputs });
      log('PEG-OUT broadcast', u.txid + ':' + u.vout, sats, 'SBTC ->', btcAmt(sats), 'BTC to', bind.btc_dest, 'tx', releaseTxid);
    } catch (e) {
      // Ambiguous: the release may already have broadcast. Do NOT delete the sentinel blindly — verify.
      const cur = doneEntry(key);
      const v = await verifyPegoutRelease(key, cur);
      if (v.status === 'confirmed') {
        markDone(key, v.txid);
        await unlockCompletedPegoutReturn(key);
        err('PEG-OUT', key, 'RPC errored but release confirmed — recorded tx', v.txid);
      } else if (v.status === 'broadcast') {
        markBroadcast(key, v.txid, { inputs: cur?.inputs });
        err('PEG-OUT', key, 'RPC errored but release DID broadcast — tracking broadcast tx', v.txid);
      } else if (v.status === 'absent') {
        if (cur?.pinned_inputs) {
          // Never fall back to unrestricted coin selection for an evicted broadcast release.
          markPending(key, { pinned_inputs: cur.pinned_inputs, pinned_blocked: String(e.message || e) });
          err('PEG-OUT', key, 'pinned-input replacement failed — holding for operator attention (no fresh coin selection):', e.message);
        } else if (isInvalidAddressError(e)) {
          markQuarantined(key, e.message, { sats });
          err('PEG-OUT quarantined (invalid destination)', key, '-', e.message);
        } else {
          clearSentinel(key);
          err('PEG-OUT release failed (not broadcast) for', key, '- will retry -', e.message);
        }
      } else {
        err('PEG-OUT release AMBIGUOUS for', key, '- keeping sentinel, NO retry until verified -', e.message, '/', v.reason);
      }
    }
  }
}

// ---- per-transfer status ----------------------------------------------------
// What happened to the transfers sent to one peg-in or peg-out address, for a
// page that wants to show a user where their bitcoin is. Read-only: it reports
// the wallets' view and the done-set, and never acts.
function stageOf(key) {
  const e = doneEntry(key);
  if (!e) return { state: 'waiting', txid: null };
  if (e.stage === 'done') return { state: 'done', txid: e.txid };
  if (e.stage === 'broadcast') return { state: 'broadcast', txid: e.txid };
  if (e.stage === 'quarantined') return { state: 'quarantined', txid: null, ...(e.reason ? { reason: e.reason } : {}) };
  return { state: 'in_progress', txid: e.txid ?? null };
}

async function pegInStatus(addr) {
  const bind = STATE.pegins[addr];
  if (!bind) return null;
  const deposits = [];
  const rows = await btcrpc('listreceivedbyaddress', [0, true, true, addr]);
  const txids = new Set((rows || []).flatMap((r) => (r.address === addr ? r.txids || [] : [])));
  for (const txid of txids) {
    const tx = await btcrpc('gettransaction', [txid, true]);
    for (const d of tx.details || []) {
      if (d.address !== addr || d.category !== 'receive') continue;
      const st = stageOf(doneKey('btc', txid, d.vout));
      deposits.push({
        txid, vout: d.vout, amount_btc: btcAmt(sat(d.amount)), confirmations: tx.confirmations ?? 0,
        // "waiting" covers both "not confirmed enough yet" and "confirmed,
        // credit on the next scan"; confirmations against min_conf says which.
        state: st.state, credit_txid: st.txid,
      });
    }
  }
  // Where Sequentia's Bitcoin anchor stands: a deposit buried to min_conf on
  // Bitcoin's active chain is credited once the anchor reaches its block.
  const anchor = REQUIRE_ANCHOR ? await anchorView() : null;
  return {
    deposit_address: addr, seq_recipient: bind.seq_recipient, created: bind.created, min_conf: BTC_MIN_CONF,
    anchor_height: anchor && anchor.ok ? anchor.anchorHeight : null, btc_tip: anchor && anchor.ok ? anchor.tip : null,
    mint_halted: Boolean(STATE.mint_halt),
    deposits,
  };
}

async function pegOutStatus(addr) {
  const bind = STATE.pegouts[addr];
  if (!bind) return null;
  const returns = [];
  const rows = await seqrpc('listreceivedbyaddress', [0, true, true, addr]);
  const txids = new Set((rows || []).flatMap((r) => (r.address === addr ? r.txids || [] : [])));
  for (const txid of txids) {
    const tx = await seqrpc('gettransaction', [txid, true]);
    for (const d of tx.details || []) {
      if (d.address !== addr || d.category !== 'receive' || d.asset !== SEQ.sbtc_asset) continue;
      const st = stageOf(doneKey('seq', txid, d.vout));
      returns.push({
        txid, vout: d.vout, amount_sbtc: btcAmt(sat(d.amount)), confirmations: tx.confirmations ?? 0,
        state: st.state, release_txid: st.txid,
      });
    }
  }
  return {
    sbtc_address: addr, btc_dest: bind.btc_dest, created: bind.created,
    min_conf: SEQ_MIN_CONF, release_min_anchor_depth: RELEASE_MIN_ANCHOR_DEPTH, returns,
  };
}

// ---- boot reconcile ---------------------------------------------------------
// On startup, resolve every placeholder-done entry (sentinel set, no final txid) a crash may have left:
// find the real tx and complete the record, or (only if provably not broadcast) clear it so the next
// scan does ONE safe retry. Anything we cannot attribute stays pending (fail closed) for a human.
async function reconcileOnBoot() {
  const keys = Object.keys(STATE.done);
  let pend = 0;
  for (const key of keys) {
    const e = doneEntry(key);
    if (!e || (e.stage !== 'pending' && e.stage !== 'broadcast')) continue;
    pend++;
    const chain = key.split(':', 1)[0];
    if (chain === 'btc') {
      const v = await verifyPeginCredit(key, e);
      if (v.status === 'confirmed') {
        markDone(key, v.txid);
        log('boot reconcile: peg-in', key, 'completed from chain, tx', v.txid);
      } else if (v.status === 'absent' && e.mint_txid) {
        const isLimiter = e.mint_kind === 'limiter' || (!e.mint_kind && LIMITER);
        if (isLimiter) {
          const m = await limiterMintFate(e.mint_txid);
          if (m === 'absent') {
            clearSentinel(key);
            log('boot reconcile: peg-in', key, 'limiter mint', e.mint_txid, 'never broadcast — cleared');
          } else {
            log('boot reconcile: peg-in', key, 'keeping limiter mint', e.mint_txid, '(' + m + ') for delivery');
          }
        } else {
          log('boot reconcile: peg-in', key, 'keeping mint', e.mint_txid, 'for delivery retry without re-minting');
        }
      } else if (v.status === 'absent') {
        clearSentinel(key);
        log('boot reconcile: peg-in', key, 'never broadcast — cleared for one safe retry');
      } else {
        err('boot reconcile: peg-in', key, 'inconclusive — leaving pending:', v.reason);
      }
    } else if (chain === 'seq') {
      const v = await verifyPegoutRelease(key, e);
      if (v.status === 'confirmed') {
        markDone(key, v.txid);
        await unlockCompletedPegoutReturn(key);
        log('boot reconcile: peg-out', key, 'confirmed on chain, tx', v.txid);
      } else if (v.status === 'broadcast') {
        if (e.stage !== 'broadcast') markBroadcast(key, v.txid, { inputs: e.inputs });
        log('boot reconcile: peg-out', key, 'in broadcast state awaiting confirmation, tx', v.txid);
      } else if (v.status === 'absent') {
        if (e.stage === 'broadcast' || e.pinned_inputs) {
          const pinned = e.pinned_inputs ?? e.inputs;
          if (!Array.isArray(pinned) || !pinned.length) {
            err('boot reconcile: peg-out', key, 'broadcast release missing without recorded inputs — leaving for operator');
          } else {
            markPending(key, { pinned_inputs: pinned });
            log('boot reconcile: peg-out', key, 'broadcast tx', e.txid, 'absent — pinned exact inputs for replacement');
          }
        } else {
          clearSentinel(key);
          log('boot reconcile: peg-out', key, 'never broadcast — cleared for one safe retry');
        }
      } else {
        err('boot reconcile: peg-out', key, 'inconclusive — leaving', e.stage + ':', v.reason);
      }
    } else {
      err('boot reconcile: unknown', key, 'inconclusive — leaving', e.stage + ': unrecognized chain in done key');
    }
  }
  if (pend) log('boot reconcile: examined', pend, 'in-flight entr' + (pend === 1 ? 'y' : 'ies'));
  if (STATE.mint_halt || VERIFY_CREDITED_DEPOSITS) {
    await checkCreditedDepositsForReorg();
  }
}

// ---- HTTP API ---------------------------------------------------------------
// POST /pegin  { seq_recipient }  -> { deposit_address }   (send real BTC here; SBTC is credited on confirm)
// POST /pegout { btc_dest }       -> { sbtc_address }       (send SBTC here; real BTC is released once final)
// GET  /status                    -> counts + reserve/supply sanity
// GET  /pegin/<deposit_address>   -> each BTC deposit to it: confirmations, state, SBTC credit txid
// GET  /pegout/<sbtc_address>     -> each SBTC return to it: confirmations, state, BTC release txid
const MAX_BODY_BYTES = 65536;
function readBody(req) {
  return new Promise((res) => {
    let b = '', tooBig = false;
    req.on('data', (d) => {
      if (tooBig) return;
      b += d;
      if (Buffer.byteLength(b, 'utf8') > MAX_BODY_BYTES) tooBig = true;
    });
    req.on('end', () => {
      if (tooBig) return res(null);
      try { res(b ? JSON.parse(b) : {}); } catch { res(null); }
    });
  });
}
function send(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); }
function checkBearerAuth(authHeader, expectedToken) {
  if (!expectedToken) return true;
  const want = Buffer.from('Bearer ' + String(expectedToken), 'utf8');
  const got = Buffer.from(String(authHeader ?? ''), 'utf8');
  return got.length === want.length && timingSafeEqual(got, want);
}

async function handleHttpRequest(req, res) {
  try {
    if (!checkBearerAuth(req.headers.authorization, HTTPCFG.token)) return send(res, 401, { ok: false, error: 'unauthorized' });
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/pegin') {
      if (STATE.mint_halt) {
        return send(res, 503, {
          ok: false,
          error: 'peg-in minting halted due to credited deposit reorganization',
          mint_halted: true,
        });
      }
      const b = await readBody(req);
      if (!b || typeof b.seq_recipient !== 'string' || !b.seq_recipient.trim()) return send(res, 400, { ok: false, error: 'seq_recipient required' });
      return send(res, 200, { ok: true, deposit_address: await newPeginAddress(b.seq_recipient) });
    }
    if (req.method === 'POST' && url.pathname === '/pegout') {
      const b = await readBody(req);
      if (!b || typeof b.btc_dest !== 'string' || !b.btc_dest.trim()) return send(res, 400, { ok: false, error: 'btc_dest required' });
      return send(res, 200, { ok: true, sbtc_address: await newPegoutAddress(b.btc_dest) });
    }
    const m = url.pathname.match(/^\/(pegin|pegout)\/([A-Za-z0-9]{20,120})$/);
    if (req.method === 'GET' && m) {
      const r = m[1] === 'pegin' ? await pegInStatus(m[2]) : await pegOutStatus(m[2]);
      if (!r) return send(res, 404, { ok: false, error: 'unknown address' });
      return send(res, 200, { ok: true, ...r });
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      let reserve = null, supply = null, reserveAddrs = null;
      try { reserve = (await btcrpc('getbalances', [])).mine.trusted; } catch {}
      try {
        const per = new Map();
        for (const u of await btcrpc('listunspent', [])) {
          per.set(u.address, (per.get(u.address) ?? 0) + u.amount);
        }
        reserveAddrs = [...per].map(([address, amount_btc]) => ({ address, amount_btc }))
          .sort((a, b) => b.amount_btc - a.amount_btc);
      } catch {}
      let supplyError = null;
      try {
        supply = await sbtcBalance();
      } catch (e) { supplyError = String(e?.message || e); }
      // SBTC owed to peg-outs awaiting BTC release. Any failure (the SBTC balance, the wallet scan or an
      // unresolvable amount) reports all four figures as null plus the reason, never 0 or a partial set.
      let earmarked = null, unreleased = null, free = null, earmarkError = null, pegoutsAwaiting = null;
      if (supplyError !== null) {
        earmarkError = 'sbtc balance unavailable: ' + supplyError;
      } else {
        try {
          const l = await pegoutLiabilities();
          // Same float scanPegins may recycle (before in-flight peg-in claims), computed in whole sats.
          const freeSats = Math.max(0, sat(supply) - l.earmarkedSats);
          earmarked = Number(btcAmt(l.earmarkedSats));
          unreleased = Number(btcAmt(l.earmarkedSats + l.unbackedSats));
          pegoutsAwaiting = l.earmarkedCount + l.unbackedCount;
          free = Number(btcAmt(freeSats));
        } catch (e) { earmarkError = String(e?.message || e); }
      }
      let mintLimiter = null;
      if (LIMITER) {
        try {
          const rec = LIMITER.load();
          if (rec) await LIMITER.reconcile(rec).catch(() => null);
          mintLimiter = LIMITER.view(LIMITER.load()) ?? { error: limiterBlocked() };
          if (rec?.token) {
            const outside = await seqrpc('listunspent', [0, 9999999, [], true, { asset: rec.token }]);
            mintLimiter.token_atoms_in_wallet = String(outside.reduce((a, u) => a + Math.round(Number(u.amount) * 1e8), 0));
          }
        } catch (e) { mintLimiter = { error: e.message }; }
      }
      return send(res, 200, { ok: true, pegins: Object.keys(STATE.pegins).length, pegouts: Object.keys(STATE.pegouts).length,
        mint_limiter: mintLimiter,
        mint_halted: Boolean(STATE.mint_halt),
        mint_halt: STATE.mint_halt || null,
        processed: Object.keys(STATE.done).length, reserve_btc: reserve, bridge_sbtc_balance: supply,
        earmarked_pegout_sbtc: earmarked, free_sbtc_balance: free, unreleased_pegout_sbtc: unreleased,
        pegout_returns_awaiting_release: pegoutsAwaiting, earmark_error: earmarkError,
        sbtc_asset: SEQ?.sbtc_asset ?? null, reserve_addresses: reserveAddrs,
        reserve_custody: sanitizeDescriptor(BTC?.multisig_desc ?? null) });
    }
    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    send(res, e && e.badRequest ? 400 : 500, { ok: false, error: e.message });
  }
}
const server = http.createServer(handleHttpRequest);

// ---- main loop --------------------------------------------------------------
let scanning = false;
async function tick() {
  if (scanning) return; scanning = true;
  try { await scanPegins(); } catch (e) { err('scanPegins:', e.message); }
  try { await scanPegouts(); } catch (e) { err('scanPegouts:', e.message); }
  scanning = false;
}

// Load a wallet the node has on disk but not loaded (after a node restart),
// so the service needs nothing run before it -- and no credentials on a
// command line or in a unit file. "Already loaded" is success.
async function ensureWalletLoaded(url, wallet, label) {
  if (!wallet) return;
  try {
    await rpc(url, 'getwalletinfo', [], wallet);
    return;
  } catch {}
  try {
    await rpc(url, 'loadwallet', [wallet]);
    log('loaded the', label, 'wallet', wallet);
  } catch (e) {
    if (!/already loaded/i.test(e.message)) err('could not load the', label, 'wallet', wallet + ':', e.message);
  }
}

function main() {
  const CFG = JSON.parse(readFileSync(CFG_PATH, 'utf8'));
  SEQ = CFG.seq; BTC = CFG.btc; HTTPCFG = CFG.http || {};
  assertSafeBtcConfig(BTC);
  SEQ_MIN_CONF = Math.max(1, Number(SEQ.min_conf ?? 1));
  BTC_MIN_CONF = resolveBtcMinConf(BTC);
  RELEASE_MIN_ANCHOR_DEPTH = resolveReleaseMinAnchorDepth(BTC, BTC_MIN_CONF);
  RELEASE_MIN_CONF = resolveReleaseMinConf(BTC);
  MIN_PEGOUT_SATS = resolveMinPegoutSats(BTC);
  REQUIRE_ANCHOR = BTC.require_anchor ?? true;
  VERIFY_CREDITED_DEPOSITS = true;
  REORG_FINAL_DEPTH = DEFAULT_REORG_FINAL_DEPTH;
  POLL_MS = Number(CFG.poll_ms || 15000);
  seqrpc = (m, p) => rpc(SEQ.rpc, m, p, SEQ.wallet);
  btcrpc = (m, p) => rpc(BTC.rpc, m, p, BTC.wallet);
  LIMITER = SEQ.mint_limiter ? new MintLimiter(SEQ.mint_limiter, seqrpc, SEQ.fee_asset) : null;
  saveState = defaultSaveState;
  STATE = loadState();
  server.listen(HTTPCFG.port || 9987, HTTPCFG.host || '127.0.0.1', async () => {
    log('listening http://' + (HTTPCFG.host || '127.0.0.1') + ':' + (HTTPCFG.port || 9987),
        '| SBTC', SEQ.sbtc_asset, '| poll', POLL_MS + 'ms', '| btc min-conf', BTC_MIN_CONF,
        '| release anchor-depth', RELEASE_MIN_ANCHOR_DEPTH, '| seq min-conf', SEQ_MIN_CONF);
    if (!REQUIRE_ANCHOR) {
      err('WARNING: btc.require_anchor is false; Bitcoin anchor and finality checks are disabled');
    }
    // Reconcile crash-left placeholders against the chain BEFORE the first scan, so a wedged peg is
    // completed (or safely re-armed) rather than stuck, and nothing is ever double-actioned.
    await ensureWalletLoaded(SEQ.rpc, SEQ.wallet, 'Sequentia');
    await ensureWalletLoaded(BTC.rpc, BTC.wallet, 'Bitcoin');
    if (LIMITER) {
      // SBTC mints only through the limiter. Say where it stands at boot: an
      // operator who has not moved the token in sees why peg-ins wait.
      try {
        const op = (await LIMITER.tool(['key', '--mnemonic-file', SEQ.mint_limiter.operator_mnemonic_file])).key;
        const rec = LIMITER.load();
        log('mint limiter: operator key', op, rec?.coin ? '| token in ' + rec.address + ', state ' + JSON.stringify(rec.state) : '| ' + limiterBlocked());
      } catch (e) { err('mint limiter: cannot run the tool:', e.message, '(peg-ins wait until it runs)'); }
    }
    try { await reconcileOnBoot(); } catch (e) { err('boot reconcile failed:', e.message); }
    tick();
    setInterval(tick, POLL_MS);
  });
}

// ---- test hook --------------------------------------------------------------
// Lets a unit test drive the scan/reconcile logic against a mock chain, with no config file, no disk
// writes and no server. Not used in production (main() alone runs when executed directly).
function __configureForTest(opts = {}) {
  lastLockedPegoutOutpoints = [];
  INFLIGHT_PEGINS.clear();
  if (opts.state) STATE = opts.state;
  if (opts.seqrpc) seqrpc = opts.seqrpc;
  if (opts.btcrpc) btcrpc = opts.btcrpc;
  if (opts.seq) SEQ = opts.seq;
  if (opts.btc) BTC = opts.btc;
  HTTPCFG = opts.http || {};
  saveState = opts.saveState || (() => {});
  if (opts.seqMinConf !== undefined) SEQ_MIN_CONF = Number(opts.seqMinConf);
  if (opts.btcMinConf !== undefined) BTC_MIN_CONF = Math.max(1, Math.trunc(Number(opts.btcMinConf)));
  else BTC_MIN_CONF = resolveBtcMinConf(opts.btc);
  if (opts.releaseMinAnchorDepth !== undefined) {
    RELEASE_MIN_ANCHOR_DEPTH = resolveReleaseMinAnchorDepth(
      { ...(opts.btc || {}), allow_low_min_conf: true, release_min_anchor_depth: opts.releaseMinAnchorDepth },
      BTC_MIN_CONF
    );
  } else if (opts.btc && opts.btc.release_min_anchor_depth !== undefined && opts.btc.release_min_anchor_depth !== null) {
    RELEASE_MIN_ANCHOR_DEPTH = resolveReleaseMinAnchorDepth(opts.btc, BTC_MIN_CONF);
  } else if (opts.btcMinConf !== undefined) {
    RELEASE_MIN_ANCHOR_DEPTH = BTC_MIN_CONF;
  } else {
    RELEASE_MIN_ANCHOR_DEPTH = resolveReleaseMinAnchorDepth(opts.btc, BTC_MIN_CONF);
  }
  RELEASE_MIN_CONF = resolveReleaseMinConf(
    opts.releaseMinConf !== undefined ? { release_min_conf: opts.releaseMinConf } : opts.btc
  );
  MIN_PEGOUT_SATS = resolveMinPegoutSats(
    opts.minPegoutSats !== undefined ? { min_pegout_sats: opts.minPegoutSats } : opts.btc
  );
  REQUIRE_ANCHOR = opts.requireAnchor ?? false;
  VERIFY_CREDITED_DEPOSITS = opts.verifyCreditedDeposits ?? opts.requireAnchor ?? false;
  REORG_FINAL_DEPTH = opts.reorgFinalDepth !== undefined
    ? Math.max(1, Math.trunc(Number(opts.reorgFinalDepth)))
    : DEFAULT_REORG_FINAL_DEPTH;
  LIMITER = opts.limiter ?? null;
}

export {
  scanPegins, scanPegouts, reconcileOnBoot, checkCreditedDepositsForReorg,
  verifyPeginCredit, verifyPegoutRelease, earmarkedPegoutUtxos,
  pegInStatus, pegOutStatus, anchorView, anchorCovers, depositIsFinal, returnIsFinal,
  newPeginAddress, newPegoutAddress, sbtcBalance,
  resolveBtcMinConf, resolveReleaseMinAnchorDepth, resolveReleaseMinConf, resolveMinPegoutSats,
  descriptorHasPrivateKey, sanitizeDescriptor, assertSafeBtcConfig,
  handleHttpRequest,
  doneEntry, isCompleted, isQuarantined, doneKey, PEGIN_MARKER,
  __configureForTest,
};

// Run the service only when executed directly (not when imported by a test).
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
