# @defuse-protocol/nearintents-mpp-sdk

## 0.6.2

### Patch Changes

- 08c4605: `nearintents.resume()` now redeems a deposit whose challenge expired while it
  was settling.

  - A credential presented after its challenge's `expires` is answered
    `payment-expired` with a challenge for the same deposit address. `resume()`
    presents the same hash on that challenge, at most ten times, and only for
    this method, the same deposit address and memo, and a challenge that has not
    expired. Nothing is paid again.
  - An mppx `Budget` now counts such a deposit once. Before, mppx's fetch loop
    built a second credential for the re-issued challenge, and a budget sized for
    one deposit refused it: the deposit was made and the request failed.
  - A hash presented by hand through `resume()` after `expires` no longer needs
    a loop of the caller's own.

  The supported mppx version is unchanged: exactly 0.22.10.

## 0.6.1

### Patch Changes

- ee31385: Document what a `sendDeposit` callback does once its deposit is sent. No
  behaviour changes.

  - `sendDeposit` may resolve with the transaction hash as soon as the deposit
    is sent; it does not have to wait for a confirmation. Until 1Click has seen
    the deposit the server answers 504, and `nearintents.resume()` presents the
    hash again.
  - Once a deposit is sent, the callback must not reject with an ordinary error:
    the client forgets a deposit address whose payment was rejected, so trying
    again on the same 402 pays that address a second time, and an mppx `Budget`
    does not count the first deposit. To fail the request instead, reject with
    mppx's `Errors.BroadcastOutcomeUnknownError`. 0.6.0 does that for the
    built-in wallet; its release note did not say that a `sendDeposit` callback
    has to do it itself.
  - README: changing a route's terms refuses the credentials of challenges
    issued before the change, for deposits already made too. Change them only
    when no payment is in flight.

## 0.6.0

### Minor Changes

- 2ab699d: The client refuses to pay without a spend cap. **Breaking for clients that
  pay by themselves.**

  - `nearintents.charge()` on the client throws when it is built with
    `walletClient` or `sendDeposit` and no `policy.maxAmountIn`, and refuses to
    pay from a wallet passed per request without one. The client cannot
    authenticate a challenge, so without a cap it paid whatever amount of
    whatever asset a server asked for. Presenting the hash of a deposit you sent
    yourself (`context.hash`) needs no policy.
  - A deposit that was broadcast but whose confirmation wait failed now throws
    mppx's `BroadcastOutcomeUnknownError` (it was a private error class). mppx's
    spending limits (`Budget`, `authorize`) therefore keep counting it; the next
    challenge for the same address still presents its hash.
  - Documentation: `maxAmountIn` bounds each deposit, not their sum. The README
    shows an mppx `Budget` for a cumulative limit.

- 92acb64: The server method is rewritten around a stateless design. **Breaking for every
  server, and for clients that present the hash of a deposit they sent
  themselves.**

  Server (`nearintents.charge`):

  - Every request without a credential mints its own 1Click quote and deposit
    address. Nothing is cached or stored when a challenge is issued, and two
    requesters are never given the same deposit address.
  - A credential is honoured only when its echoed challenge was signed by this
    server, under this realm, for this route's terms, and is less than 24 h past
    its deposit deadline, which is now signed into the request as
    `methodDetails.depositDeadline`. Anything else is answered
    `invalid-challenge` with an unpayable placeholder challenge. Challenges
    issued by 0.5.x are refused: upgrade while no payment is in flight.
  - One receipt per deposit address: a final outcome takes an atomic settled
    marker, and the in-flight claim is held on the deposit address. A request
    for an address that is being settled answers 504.
  - `INCOMPLETE_DEPOSIT` is no longer final: it answers `payment-insufficient`
    and settles nothing, so the same credential redeems after a top-up.
  - New parameters: `secretKey` (a string or an array; default
    `MPP_SECRET_KEY`) and `realm`, which must match what `Mppx.create()` uses.
    `store` and `amountOut` are now required. Removed: `expiresWindow`,
    `storeKeyPrefix`, the `quote.reused` event, and the exported record types
    `DepositState`, `HashState`, `QuotePointer` and `StoreItemMap`.
  - A price set on a route (`methodDetails.amountOut`) is no longer honoured:
    the method throws. Create one `charge()` per price.
  - `verify` holds a request for 25 seconds by default. 503 and 504 answers
    carry `Retry-After`, 5 to 60 seconds growing with the time estimate. A 1Click outage or 429 while quoting answers 503
    instead of an unhandled error. A replayed hash or deposit address answers
    `invalid-challenge`.
  - Events: `settlement.terminal` carries `swapped` and is reported only by the
    request that settles the deposit; an incomplete deposit is reported as
    `settlement.suspended` with reason `incomplete`; the new
    `credential.refused` says why an echoed challenge was refused (a realm or
    key that differs from `Mppx.create()` shows there); `quote.minted` carries
    the 1Click asset ids and reports the deposit deadline. Token list entries
    marked `(DEPRECATED)` are never used.

  Client:

  - New `nearintents.resume()`: a fetch wrapper that presents the same
    credential again while the server answers 5xx. Use it as the mppx client's
    `fetch`. After a 503 or 504, a new `mppx.fetch()` is a new purchase at a new
    deposit address. On 503 and 504 it keeps presenting for as long as the
    deposit can still settle (the challenge's deposit deadline plus its time
    estimate), never longer than `maxDurationMs` (4 hours by default); any
    other 5xx gets 10 attempts, and `attempts` sets a hard cap instead.
    Aborting the request's signal ends a wait, and `maxDelayMs` caps what
    `Retry-After` can ask for.
  - The client refuses to broadcast a deposit after the challenge's
    `methodDetails.depositDeadline`.
  - A deposit you sent yourself has to be presented against the 402 you paid:
    build the credential for that challenge with mppx's `Credential.from` (the
    README shows how). `mppx.fetch(url, { context: { hash } })` asks for a new
    challenge, so it would present the hash against a different address.

  Deployment: use a durable store shared by every instance (it is what prevents
  a second delivery) and put a rate limiter in front of paid routes (every
  request without a credential costs one 1Click quote).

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
