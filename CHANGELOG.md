# @defuse-protocol/nearintents-mpp-sdk

## 0.5.3

### Patch Changes

- c5e1399: Adopt mppx 0.22.10: bump the exact dev and peer dependency pin from 0.22.0 so
  fresh installs alongside the latest mppx resolve without a peer conflict. The
  intervening upstream patch releases add secret key rotation, an opt-in
  HTTPS-only mode and store expiry, and change Tempo, Stripe and identity code
  this method does not use. This method's own code is unchanged. Consumers must
  upgrade mppx to 0.22.10.

## 0.5.2

### Patch Changes

- c3bf2a3: Only a 1Click `SUCCESS` with the exact no-payout signature (no output amount,
  no intent hash, no destination hash) is refused for good; any other `SUCCESS`
  without full swap evidence, including an empty intent hash, answers a
  retryable 503 and spends nothing. The no-payout refusal now states the
  deposited amount and that no more funds should be sent to the address. A
  cached quote is reused only while half the deadline buffer is still left.

## 0.5.1

### Patch Changes

- 3079cac: The server refuses a 1Click `SUCCESS` without swap evidence (an output amount
  and an intent hash) with `payment-insufficient` instead of delivering the
  resource, takes the receipt `reference` from the destination-chain hash or else
  the NEAR intent hash, and no longer reuses a cached quote past the deadline it
  requested from 1Click. The built-in EVM broadcast refuses a deposit address or
  token that is not a 20-byte address, an asset other than an erc20 token or a
  native coin, and an amount that does not fit in a uint256. 1Click 429, 408 and
  unparseable success responses count as temporary outages.

## 0.5.0

### Minor Changes

- bd46179: Adopt mppx 0.22.0: bump the exact dev and peer dependency pin from 0.17.0.
  The intervening upstream releases change identity, session, Tempo and x402
  APIs this method does not use; Challenges now carry a stateless `_mpp_nonce`.
  mppx 0.22.0 clients stop after an `invalid-challenge` answer instead of paying
  the next Challenge, so after a refund the payer's next request settles on a
  fresh quote. Consumers must upgrade mppx to 0.22.0, which requires viem
  2.57.19 or later.

### Patch Changes

- a5aa942: Fixed the client paying a deposit address twice. After a refund or a short
  deposit, the server's retry challenge can still name the spent quote, and
  mppx's fetch paid it again. A client method instance now pays each deposit
  address (and memo) at most once per payer and re-presents the first deposit's
  hash, including after a broadcast whose confirmation wait failed, and the
  built-in EVM broadcast presents the hash of the transaction that was mined.
  This holds within one method instance, so keep one per payer session; a retry
  after a 1Click outage then settles without a new deposit while the server
  still offers that quote. A deposit is forgotten 24 hours after the latest
  `expires` of a challenge for it, so a long-lived client's memory stays bounded.

## 0.4.1

### Patch Changes

- a8a2773: Map more 1Click tokens to CAIP-19. Tron (`tron:728126428`) and Aptos
  (`aptos:1`) are now built-in networks, and TRX, APT and STRK have native coin
  types. TON now renders as the registered `tvm:-239`; `ton:-239` is still
  accepted as input. Asset references are percent-encoded when rendered and
  decoded when matched, so Sui (`::`) and TON or NEAR (`_`) tokens produce
  schema-valid ids; the new `Types.encodeAssetReference` and
  `Types.decodeAssetReference` helpers expose this. The built-in EVM broadcast
  pays the decoded token reference. Tron and Aptos transaction hashes now match
  and key the replay store case-insensitively, ignoring an optional `0x` prefix.

## 0.4.0

### Minor Changes

- 97b7d06: Adopt mppx 0.17.0: bump the exact dev and peer dependency pin from 0.15.0.
  The intervening upstream minors (0.16 per-route identity, 0.17 payment-stage
  identity) change APIs this method does not use; no code changes. Consumers
  must upgrade mppx to 0.17.0.

## 0.3.0

### Minor Changes

- 8a46506: Adopt mppx 0.15.0: bump the exact dev and peer dependency pin from 0.10.1,
  and raise the `zod` dependency to `^4.6.7` so it dedupes with mppx's own zod
  (two copies broke declaration emit). The intervening upstream minors
  (0.11–0.15) change Tempo/EVM built-ins and standalone credential APIs that
  this method does not use; no code changes. Consumers must upgrade mppx to
  0.15.0, which itself requires viem >= 2.57.1.
- 5800922: Implement draft-nearintents-charge-01 (tempoxyz/mpp-specs#299): payer-resolved
  refund addresses bound into the challenge and pinned by the client
  (`policy.expectedRefundTo`); the presented hash is matched against the observed
  origin-chain transactions on every terminal outcome before the quote is retired
  or the hash consumed; chain-canonical hash comparison for replay keys; and
  validation of the numeric charge options.

  Upgrade notes: replay-store hash keys now include the origin network
  (`nearintents-mpp-sdk:hash:<caip2>:<canonical hash>`). Multi-instance
  deployments must pause new payment traffic, drain in-flight settlements, replace
  all instances, and then resume; do not run old and new versions together. A
  settlement timeout after any observed status now returns 504 (`timeout`) instead
  of the last 503 (`unavailable`).

## 0.2.0

### Minor Changes

- 2d4e484: Adopt mppx 0.10.1: bump the exact dev and peer dependency pin from 0.8.19.
  This crosses two upstream breaking minors — 0.9.0 (removed machineUSD flows,
  unused by this method) and 0.10.0 (recipient-allowlist enforcement in mppx's
  built-in methods, not applicable here) — with no code changes; the full suite
  passes against 0.10.1. Fixes fresh installs alongside the latest mppx failing
  on a peer conflict. Consumers must upgrade mppx to 0.10.1.

## 0.1.3

### Patch Changes

- 1dd8540: Adopt mppx 0.8.19: bump the exact dev and peer dependency pin from 0.8.15 so
  fresh installs alongside the latest mppx resolve without a peer conflict.

## 0.1.2

### Patch Changes

- ed00c70: Adopt mppx 0.8.15: bump the exact dev and peer dependency pin from 0.8.13 so
  fresh installs alongside the latest mppx resolve without a peer conflict.

## 0.1.1

### Patch Changes

- 078e49d: Bumped the pinned `mppx` peer dependency to `0.8.13` (verified: receipt
  extension fields round-trip and the full mock-1Click e2e suite passes against
  it) and improved the README (clearer client policy guidance, reorganized
  operational notes).

## 0.1.0

### Minor Changes

- 06f7e8d: Initial release of the `nearintents` payment method for MPP (Machine Payments
  Protocol) — cross-chain HTTP 402 payments settled by the NEAR Intents 1Click
  API.

  - **Server method** (`nearintents.charge` from `/server`): each 402 challenge
    carries a unique single-use 1Click deposit address minted via a wet
    `EXACT_OUTPUT` quote (the merchant receives an exact amount of its chosen
    asset on its chosen chain); verification confirms the client's deposit by
    1Click status observation and drives the swap to a terminal state. Atomic
    replay protection (in-flight hash claims with lease recovery,
    consume-on-terminal), quote caching with early refresh, `settlement-failed`
    problem mapping, 503/504 semantics for backend unavailability and settlement
    timeouts (credential re-presentable), structured `onEvent` settlement
    observability, and `referral: "mpp"` distribution-channel attribution on
    every quote.
  - **Client method** (`nearintents.charge` from `/client`): spec MUSTs enforced
    as assertions (schema validation, `expires` refusal, payment policy with
    origin/currency allowlists, per-asset `maxAmountIn` caps and destination
    pinning); pays via built-in EVM wallet broadcast, a `sendDeposit` callback
    for non-EVM origins, or an already-broadcast `context.hash`.
  - **Receipts** carry the spec-required `challengeId`, `originTxHash`, and
    `destinationNetwork` extension fields (requires `mppx >= 0.8.6`).
  - Conformance wire vectors generated through mppx primitives from the spec's
    examples (Arbitrum USDC and native BTC origins); mock-1Click e2e suite; the
    flow is live-verified end to end, including a real funded Arbitrum-USDC →
    NEAR-USDC payment.
