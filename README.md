# sbtc-bridge

An **independent, application-level** BTC ⇄ SBTC custody peg for Sequentia: SBTC is pegged
1:1 to BTC held in the bridge's multisig reserve. It is **not** Elements' consensus peg and
needs no consensus change — it is a standard lock-and-issue bridge, no closer to consensus
than any third-party bridge.

- **SBTC** is a normal, unprivileged, **reissuable** Sequentia asset pegged 1:1 to the
  reserve BTC. Its reissuance token sits in a **mint limiter** covenant
  ([sequentia-contracts](https://github.com/ConcatenaLabs/sequentia-contracts),
  `templates/mint_limiter`): the bridge's operator key mints at most an allowance per window of
  blocks, and a cold key that never reaches the bridge host can brake every mint and, after a
  long delay, take the token back. A leaked operator key cannot mint an unbounded supply.
- **Reserve BTC** lives in a fixed **N-of-M operator multisig** on Bitcoin (testnet4), held
  as a descriptor wallet in bitcoind. On the testnet the multisig is 2-of-3 and
  `setup-sbtc.mjs` generates all three keys on the bridge host, so today a single operator
  controls the reserve; `GET /status` returns the live descriptor in `reserve_custody`.
  Production splits the keys across independent operators.
- **Native BTC stays the privileged asset** everywhere; SBTC is just a wrapper for the two
  use-cases in the design doc (resting DEX limit orders; confidential-tx wrapping).

It is a **trusted** bridge — a BTC peg cannot be trustless without Bitcoin covenants. Users
trust the N operators to keep the reserve 1:1 and not abscond.

Design: [`DESIGN.md`](DESIGN.md).

## Flows
- **Peg-in**: `POST /pegin {seq_recipient}` → a fresh BTC deposit address. Send real BTC there;
  once the deposit has at least `btc.min_conf` confirmations on Bitcoin's active chain (default
  and floor `6` outside explicit regtest/test mode), its block hash matches Bitcoin's canonical
  chain (`getblockhash(height)`), **and** Sequentia's Bitcoin anchor has reached the block
  holding it, the bridge sends **SBTC 1:1** to `seq_recipient`, spending its held float first and
  minting only the shortfall. A mint is a spend of the mint limiter, minted to the bridge wallet
  and recorded before it is broadcast; the credit is sent once it confirms. A peg-in that would
  take the window over its allowance waits for the next window, and while the limiter is braked
  every peg-in that needs a mint waits. Because a credit transaction is an ordinary Sequentia
  transaction that can return to the mempool and be re-mined after a Sequentia anchor
  reorganization, peg-in safety relies on Bitcoin burial depth rather than assuming a Bitcoin
  reorg erases the credit; if a previously credited deposit ever leaves Bitcoin's active chain
  or becomes conflicted, the bridge raises a critical alarm and halts all further peg-in
  minting/crediting for operator intervention. An unconfirmed deposit is never credited.
- **Peg-out**: `POST /pegout {btc_dest}` → a fresh Sequentia address. Send SBTC there; once the
  Sequentia block holding it is final, the bridge **releases reserve BTC 1:1** to `btc_dest`.
  Final means the block is on the node's active chain, reports all five explicit Sequentia
  finality fields (`posfinal === true`, `anchorstatus === 'standing'`, `chain_operational === true`,
  `unresolvedconflict === false`, and sufficient `anchordepth`), and is anchored at a Bitcoin
  block that the bridge's bitcoind has on its best chain (`getblockhash(height) === anchorhash`)
  with at least `max(btc.min_conf, btc.release_min_anchor_depth)` confirmations (default floor `6`,
  `12` in `config.example.json`). A release is a Bitcoin transaction and cannot be undone once
  broadcast, so `btc.release_min_anchor_depth` can enforce a deeper anchor burial requirement
  than deposits. The returned SBTC is
  **not burned** (`destroyamount` cannot pay its fee in a non-SEQ asset); it stays in the bridge
  wallet as float, out of circulation, and is spent by the next peg-in before anything new is
  reissued.
- `GET /status` → `pegins`, `pegouts`, `processed` counts, `reserve_btc`, `bridge_sbtc_balance`,
  `earmarked_pegout_sbtc` (SBTC held in peg-out returns whose BTC release has not confirmed, at
  any confirmation depth: exactly what peg-in credits lock and may not recycle),
  `free_sbtc_balance` (`bridge_sbtc_balance` minus that, floored at 0: the float a credit may
  recycle before in-flight peg-in claims), `unreleased_pegout_sbtc` (everything still owed to
  peg-outs, including any return no longer held as a wallet coin; equal to
  `earmarked_pegout_sbtc` in normal operation), `pegout_returns_awaiting_release` and
  `earmark_error` (these four figures are all `null`, with the reason here, whenever the SBTC
  balance or the wallet cannot be read or returns a malformed result or amount; they are never
  reported as 0 or as a partial set on failure), `sbtc_asset`, `reserve_addresses` (per-address reserve balances, checkable against any
  explorer), `reserve_custody` (the live public multisig descriptor), `mint_halted` / `mint_halt`
  (whether credited-deposit reorg detection has halted further peg-in minting/crediting), and
  `mint_limiter`: the covenant
  that holds SBTC's reissuance token (its instance, address, coin and state, the allowance per
  window, whether it is braked or recovered), followed on chain, and `token_atoms_in_wallet`,
  which must be zero.
- `GET /pegin/<deposit_address>` → the bound `seq_recipient` and every BTC deposit to that
  address: amount, confirmations (against `min_conf`), `state` (`waiting`, `in_progress`,
  `done`) and the SBTC `credit_txid` once credited, plus `anchor_height` and `btc_tip`: a
  deposit with `min_conf` confirmations in block `btc_tip - confirmations + 1` is credited once
  `anchor_height` reaches it.
- `GET /pegout/<sbtc_address>` → the bound `btc_dest` and every SBTC return to that address,
  with the same fields and the BTC `release_txid` once released. A confirmed return shows
  `waiting` until its block is final.

SBTC is minted ONLY against a confirmed BTC deposit, so **circulating** SBTC (issued minus
`bridge_sbtc_balance`) always equals the reserve BTC; total issued supply equals peak circulation.

All routes require `Authorization: Bearer <http.token>` when `http.token` is set. Leaving the
token empty disables auth entirely, so never do that off localhost.

## Run
1. One-time provisioning:
   ```sh
   SBTC_SEQ_RPC=http://<rpcuser>:<rpcpassword>@127.0.0.1:18776 \
   SBTC_BTC_RPC=http://<rpcuser>:<rpcpassword>@127.0.0.1:48332 \
   node setup-sbtc.mjs
   ```
   creates the `sbtc-reserve` 2-of-3 descriptor wallet in bitcoind, issues the reissuable SBTC
   asset in the `sbtc-bridge` Sequentia wallet and writes `config.json`. Optional:
   `SBTC_SEQ_WALLET`, `SBTC_BTC_WALLET`, `SBTC_HTTP_PORT`, `SBTC_FEE_ASSET` (the asset the bridge
   pays its own Sequentia fees in; default USDX) and `SBTC_REGISTRY_SEED` (path to the registry
   seed file to patch with the SBTC entry). Re-running reuses an existing asset id and reserve
   wallet. To fill the config by hand instead, start from `config.example.json`.
2. Move SBTC's reissuance token into its mint limiter, once, with the bridge stopped. Build the
   tool in a sequentia-contracts checkout
   (`cargo build --release --manifest-path tools/mint-limiter/Cargo.toml`), make the operator key
   on this host (`mint-limiter key --new --mnemonic-file limiter-operator.words`), make the cold
   key on another machine (`mint-limiter key --new` prints its words once; write them down
   offline), set `seq.mint_limiter` in `config.json` (`tool`, `operator_mnemonic_file`, and
   `record`, the file the limiter's state is kept in), then:
   ```sh
   node limiter-move.mjs --cold-key <cold key> --window <blocks> \
       --allowance <atoms per window> --recovery-delay <units of 512 s>
   ```
   It moves every unit of the token, or none, and refuses to run twice. The cold key signs the
   brake once, in advance (`mint-limiter arm-signature --instance <instance> --mnemonic-file
   <cold words>`, the instance being `record`'s `instance`); whoever holds that signature can stop
   every mint with the tool's `build` (path `arm`), and only the cold key lifts the brake or, after
   the recovery delay, takes the token (paths `disarm`, `recover`). With `seq.mint_limiter` set and
   no record, the bridge mints nothing; without `seq.mint_limiter` it reissues from its wallet.
3. `npm start` (`node bridge.mjs`). `SBTC_BRIDGE_CONFIG` and `SBTC_BRIDGE_STATE` override the
   `config.json` / `state.json` paths. At startup the service loads its two node wallets itself
   when a node has them on disk but not loaded, so a service manager needs to run nothing
   before it, and no RPC credentials ever appear on a command line or in a unit file.
4. `npm test` runs the unit tests against a mock chain, and, with `SEQUENTIAD` and `MINT_LIMITER`
   naming the node and the tool, a peg-in suite on a Sequentia regtest node: the token moved into
   its limiter whole, peg-ins minted through the covenant and credited once, one over the
   window's allowance credited in the next window, and the brake, applied by another party with
   the cold key's signature, followed and honoured. `npm run check` is a syntax check.

The bridge orchestrates the two node wallets over RPC and hand-rolls no crypto: a mint is a
spend of the mint limiter, built and signed by `mint-limiter` (which reaches no node and holds no
credential) with the bridge wallet signing its fee coin; the Sequentia node signs the send, and
bitcoind (holding the multisig descriptor) signs the reserve release via PSBT.

## Development & Safety Invariants

The service consists of Node 18+ ES modules with no runtime dependencies: `bridge.mjs` (HTTP API,
polling loop, and reconciliation), `limiter.mjs` (mint limiter covenant integration),
`setup-sbtc.mjs` (one-time provisioning), and `limiter-move.mjs` (one-time token move into the mint
limiter). CI (`.github/workflows/tests.yml`) runs `npm run check` and `npm test` on Node 18.

Changes to the credit or release paths must preserve the following invariants (all covered by unit
tests in `test/`):

- **Crash safety and ambiguous post-broadcast failures.** Each deposit and return is marked pending
  before broadcast and completed only with a verified txid. An error after broadcast never clears
  the pending sentinel, so an RPC timeout cannot double-mint SBTC or double-release reserve BTC on
  retry. Peg-in credits carry a unique wallet comment (`sbtc-pegin:<key>`), and a peg-out persists
  its decoded txid and reserve inputs before `sendrawtransaction`. On startup (`reconcileOnBoot`)
  and before any retry, the bridge verifies pending entries against chain state and fails closed
  when chain state is inconclusive.
- **Mint limiter single-spend safety.** When `seq.mint_limiter` is configured, SBTC is reissued
  only through the mint limiter covenant, never via bare `reissueasset`. A limiter mint's txid is
  deterministic before broadcast (the covenant signs every input and output) and is persisted on the
  credit's pending entry (`mint_txid`) before broadcast. The credit is sent only once that mint
  confirms, because a transaction spending an input not owned by the wallet is untrusted until
  confirmed. A pending `mint_txid` is never cleared while the mint can still land, and a retry
  spends the same limiter coin so two mints for one credit can never both confirm.
- **Peg-in / peg-out wallet isolation.** Because both flows share one Sequentia wallet, owed
  peg-out returns are earmarked via `listunspent` with `include_unsafe = true` (capturing 0-conf
  returns immediately), locked out of coin selection with `lockunspent`, and subtracted from
  recyclable float immediately before each credit send rather than once per poll loop. A failed
  earmark scan fails that credit closed rather than minting or risking spending a pending peg-out's
  SBTC.
- **Credited-deposit reorg halt and recovery.** Once a BTC peg-in deposit is credited, the bridge
  continues verifying it against Bitcoin's active chain until it reaches 100 confirmations
  (`reorg_final: true`). While bitcoind is in initial block download, catching up / reindexing below
  a deposit's height, or rescanning the wallet, peg-in minting pauses for that tick without setting
  a permanent halt. On a synced, non-rescanning node, if a credited deposit is conflicted, evicted,
  or its confirming block leaves Bitcoin's active chain, the bridge logs a `CRITICAL ALARM [MINT
  HALT]`, persists `mint_halt` in `state.json`, returns HTTP `503` on `POST /pegin`, reports
  `mint_halted: true` on `GET /status` and `GET /pegin/<address>`, and refuses all further peg-in
  minting/crediting across restarts. To recover after investigating: stop the bridge, inspect
  `mint_halt` in `state.json` (or `GET /status`), reconcile reserve BTC against circulating SBTC
  and cover any reserve shortfall, mark the offending entry in `done` (`state.json`) with
  `"reorg_final": true` so boot does not immediately re-trigger the halt (**never delete the
  `done` entry**, as deleting it could cause a later re-mined deposit to be credited twice),
  remove the `"mint_halt"` key from `state.json`, and restart the service.
- **General design rules.** Fail closed, verify against chain state rather than local state, and
  keep the window between a safety check and the send it protects as narrow as possible. Sequentia
  fees are paid in the configured ordinary asset (`seq.fee_asset`) under the open fee market rather
  than in the Sequence token by default. RPC credentials are sent in an `Authorization: Basic`
  header rather than embedded in the URL, as Node's `fetch` rejects inline credentials.

### Configuration & Secrets

`config.json`, `state.json`, `limiter.json`, mnemonic files (`*.words`, such as the mint limiter's
operator mnemonic), and `*.log` are gitignored. Keep real RPC credentials, bearer tokens, multisig
descriptors, and the SBTC asset ID out of `config.example.json` and any committed files.
