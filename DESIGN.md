# SBTC — an independent multisig BTC bridge for Sequentia, and the DEX silent-peg

This is the design for SBTC and its DEX integration; `bridge.mjs` in this
repository implements the bridge. It is deliberately narrow:
**Sequentia uses NATIVE BTC**; SBTC exists only for the two use-cases below, and it is built
as an **ordinary application-level bridge — NO consensus code.**

## 0. Why SBTC exists (and why it is narrow)

Sequentia's identity is **native Bitcoin, not a Liquid-style pegged BTC**. Native BTC is the
distinct, privileged asset in every wallet (the only asset shown at 0 in a fresh wallet, top
of the send/receive dropdowns) and stays that way.

There is exactly one thing native BTC cannot do: **rest a DEX limit order while the user is
offline.** Bitcoin has no covenants; Elements does. A resting, partial-fillable, offline
limit order needs a covenant, which needs a Sequentia asset. So a BTC limit order is handled
by wrapping the user's real BTC into **SBTC** for the duration of the rest. SBTC is also
exposed publicly as a normal, unprivileged asset (e.g. confidential-tx wrapping).

**A BTC bridge cannot be trustless** — releasing real BTC "iff SBTC was burned" is only
enforceable on Bitcoin with covenants (which don't exist). So SBTC is a **trusted** bridge.
Committee-custody was ruled infeasible (Bitcoin can't verify the committee's BLS certs or
express its 126-of-250 threshold, and custody can't rotate per block). **Decision: a fixed
N-of-M operator multisig**, and — because that custody is a plain multisig, not the PoS
committee — it is built as an **independent bridge, not the consensus peg.**

## 1. No consensus, no native peg, no policy-asset entanglement

We do **not** enable Elements' native two-way peg (dormant, federation-based, and its minted
`pegged_asset` is coupled to the policy/subsidy asset). Instead:

- **SBTC is a normal REISSUABLE Sequentia asset**, issued exactly like GOLD/USDX/…, with its
  **reissuance token held in a mint limiter covenant**
  ([sequentia-contracts](https://github.com/ConcatenaLabs/sequentia-contracts),
  `templates/mint_limiter`): the bridge's operator key mints at most an allowance per window of
  blocks, and the operators' cold key can brake every mint and, after a long delay, recover the
  token. It is distinct from tSEQ by construction (just another asset id), so the policy-asset
  coupling never arises, and **there is zero consensus / chainparams change.**
- The bridge is **no closer to consensus than any third-party bridge** anyone could deploy on
  Sequentia. `has_parent_chain` stays `false`; anchoring is untouched.

## 2. The SBTC bridge — an independent, application-level service

A standard **lock-and-issue** bridge with two custody roles, both held by the same fixed
**N-of-M operator set** (testnet: we run all N; break-and-fix is fine):

- On **Bitcoin (testnet4):** an N-of-M multisig address holding the reserve BTC.
- On **Sequentia:** the **reissuance token** for SBTC, in its mint limiter, so the operators
  issue SBTC 1:1 against the reserve and no single hot key can issue more than a window's
  allowance before the brake stops it.

Trust model: users trust the N operators to keep the reserve 1:1 and not abscond or
over-issue — the same trust as any custodial bridge, and the trust the user accepted in
choosing a fixed multisig. This is a *reserve*, not fronted market-maker inventory: SBTC enters
circulation only against a real BTC deposit and leaves it when BTC is released, so
circulating SBTC (issued, less the float the bridge holds) equals the reserve.

## 3. Peg-in / peg-out (the bridge service)

- **Peg-in:** the user sends real BTC to a deposit address of the bridge's N-of-M multisig on
  testnet4. Once the deposit has at least `btc.min_conf` confirmations on Bitcoin's active chain
  (default/floor `6` outside explicit regtest/test mode), its block hash matches Bitcoin's
  canonical chain, **and** Sequentia's Bitcoin anchor has reached the block holding it, the
  bridge sends **SBTC 1:1** to the user's Sequentia address, spending the SBTC float it holds
  first and reissuing only the shortfall. Because a credit transaction is a normal Sequentia
  transaction that can return to the mempool and be re-mined after an anchor reorganization,
  safety relies on Bitcoin burial depth rather than assuming a Bitcoin reorg removes the credit;
  if a previously credited deposit ever leaves Bitcoin's active chain or conflicts, the bridge
  raises a critical alarm and halts further minting/crediting for operator intervention.
- **Peg-out:** the user sends SBTC to a bridge address on Sequentia; once the block holding it
  is explicitly final (on the active chain, with `posfinal === true`, `anchorstatus === 'standing'`,
  `chain_operational === true`, `unresolvedconflict === false`, and anchored on Bitcoin's active
  chain at depth `>= max(btc.min_conf, btc.release_min_anchor_depth)`), the bridge **releases
  reserve BTC 1:1** from the multisig to the user's Bitcoin address. The returned SBTC is
  **not burned**: `destroyamount` cannot pay its fee in a non-SEQ asset, so it stays in the
  bridge wallet as float, out of circulation, and the next peg-in spends it before anything new
  is reissued.
- Idempotent and crash-safe (persisted sets of processed deposits and peg-outs); never credits
  unbacked SBTC, never double-spends a reserve UTXO, never releases more than was returned.
  This is the security-critical component; keep it simple and auditable. Both flows are
  exposed publicly (SBTC is a usable asset).

## 4. SBTC as an asset, and the PUBLIC bridge (Compages)

- Registry entry (ticker **SBTC**, subtitle "Pegged Bitcoin"), a normal **unprivileged**
  asset — one row among equals in the wallet. **Native BTC stays the privileged, distinct
  asset.**
- The **public wrap/unwrap BTC↔SBTC interface goes into Compages**, the cross-chain bridge
  product (today Ethereum↔Sequentia; expanding to Solana and other networks — Bitcoin is a
  natural addition), **NOT** a standalone wallet UI. Compages calls the sbtc-bridge
  `/pegin` and `/pegout`. This is for direct/public use (e.g. confidential-tx wrapping),
  separate from the DEX silent path below.

## 5. The DEX silent peg — an OPT-OUT for resting on-chain-BTC LIMIT orders ONLY

SBTC touches the DEX in exactly ONE narrow case, and even then optionally. **Precise scope
(do not overreach):**

- SBTC is used **only** when the user **pays with on-chain BTC AND** the order type is
  **LIMIT** (resting). **Market** orders and **any Lightning** leg **never** use SBTC — they
  are pure **native BTC** (interactive / LN).
- For that one case the composer shows a **"Keep resting while offline"** toggle, **default
  ON**, toggleable off, with the hint: *if on, your order rests as pegged BTC (SBTC) so it
  stays live while you're offline; your funds return as regular BTC if it fills or is
  cancelled.*
  - **ON (default):** the wallet silently **pegs in** the maker's real BTC → SBTC and rests
    the SBTC in a **covenant** (`CovenantTerms.asset_b = SBTC id`) on the `<asset>/BTC` book
    pair — partial-fillable, offline-liftable. On fill the taker's SBTC silently **pegs out**
    → real BTC. Transparent; the user places and receives native BTC.
  - **OFF:** the order does **not** use SBTC. It rests as a native-BTC HTLC (trustless, but
    time-bounded and needing the user online to refund) — the user trades the peg's
    convenience for staying fully native. If even that isn't wanted, the limit order is simply
    not offered as offline-resting.

The covenant / matcher / relay plumbing (partial fills, CrossRail, the settler) already
exists; the wallet-side toggle + peg-in/out calls are the new wiring.

### 5.1 Book routing — the SELECTED asset, NEVER the locked asset

SBTC is also a normal asset, so genuine SBTC pairs exist (SBTC/EURX, BTC/SBTC, …) with their own
books. The silent peg must NOT blur them into the native-BTC books. Two hard invariants:

- **A book is chosen by the asset the user SELECTED, not by what the covenant locks.** A BTC
  on-chain LIMIT order with the toggle ON locks SBTC in its covenant, but the user selected
  **BTC** — so it rests in the **BTC/<quote>** book (e.g. `EURX/BTC`) and must **NEVER** appear
  in the **SBTC/<quote>** book. The `SBTC/<quote>` book is for users who EXPLICITLY chose SBTC;
  mixing a silently-pegged BTC order into it would mis-sell parent-chain BTC liquidity as SBTC,
  and vice-versa. So an order carries its **book `pair`** (`EURX/BTC`) SEPARATELY from its locked
  **`asset_b`** (the SBTC id). Matching, depth, and the pair bar all read `pair`; only the
  covenant plumbing sees the SBTC id.
- **A `peg_out_on_fill` marker rides with the order.** TRUE only for a silently-pegged BTC order:
  on fill the settler pegs the covenant's SBTC back OUT to real BTC so the **TAKER receives
  parent-chain BTC**. A genuine SBTC order (user selected SBTC) has it FALSE — its SBTC transfers
  as SBTC, no peg. Both kinds lock SBTC in the covenant; they differ only in which book they rest
  in and whether the peg reverses on fill.

- **Implementation note (as built): `advertise_sell_as` + a MANDATORY SBTC binding.** The wallets
  implement the "advertise the locked SBTC as BTC" mechanism via an `advertise_sell_as` field on
  the covenant offer (the covenant's `asset_a` stays the SBTC id; the advertised pair side is BTC)
  rather than a separate `peg_out_on_fill` wire flag; peggedness is inferred from "a covenant
  resting in a BTC book". Because that inference is otherwise spoofable, a taker MUST verify the
  covenant actually locks SBTC — `covenant.asset_a == the known SBTC asset id` — before treating a
  BTC-advertised covenant as pegged BTC and promising the user real BTC on redeem; a BTC-advertised
  covenant that locks any other asset MUST be refused (it is a mis-sell of a junk asset as BTC).
  This binding check is REQUIRED in every taker (web + Ambra) and is the enforceable substitute for
  a trusted `peg_out_on_fill` flag.

**BTC/SBTC is a real, if redundant, pair and is ALLOWED.** A BTC on-chain LIMIT maker there pegs
BTC → SBTC to rest (in the `SBTC/BTC` book, `pair` quote = BTC, `peg_out_on_fill` = true), and on
fill pegs SBTC → BTC to the taker while receiving the taker's SBTC — internally SBTC↔SBTC,
user-facing BTC↔SBTC. Do not special-case-block it.

## 6. Where each part lives

No part of SBTC is consensus code.

- **The bridge service:** `bridge.mjs` in this repository, which mints through the mint limiter
  (`limiter.mjs`; the token moves in once with `limiter-move.mjs`). On the testnet the reserve
  multisig is 2-of-3, and `GET /status` returns its live descriptor (`reserve_custody`) and the
  mint limiter's state (`mint_limiter`).
- **SBTC in the wallets**, as an ordinary unprivileged asset with no wrap/unwrap UI of its own:
  the SWK web wallet (`sbtc.js`, and the silent peg in `swap.js`) and Ambra
  (`sbtc_client.dart`, `sbtc_peg_service.dart`).
- **Public wrap and unwrap:** [Compages](https://github.com/ConcatenaLabs/compages), which
  proxies this service's `/pegin` and `/pegout` beside its other bridges.
- **The DEX silent peg** (section 5): the "Keep resting while offline" toggle, shown only for
  on-chain BTC-paying limit orders, in the same wallets; market orders and every Lightning leg
  stay native BTC.
