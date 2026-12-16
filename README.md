# nearintents-mpp-sdk

Reference implementation of the **`nearintents` payment method** for
[MPP (Machine Payments Protocol)](https://mpp.dev) enabling cross-chain HTTP 402
payments settled by [NEAR Intents](https://near-intents.org): clients pay on
any supported chain, merchants receive an exact amount on theirs. Extends
[`mppx`](https://github.com/wevm/mppx). The original spec this implementation is based on is found at [Tempo's MPP specs repository](https://github.com/tempoxyz/mpp-specs/blob/main/specs/methods/nearintents/draft-nearintents-charge-01.md).

## Usage

Server (see [`src/server/Charge.ts`](src/server/Charge.ts) for all options):

```ts
import { Store } from 'mppx'
import { Mppx } from 'mppx/server'
import { nearintents } from '@defuse-protocol/nearintents-mpp-sdk/server'

// Mppx.create() and nearintents.charge() both read the HMAC key from MPP_SECRET_KEY.
const mppx = Mppx.create({
  methods: [
    nearintents.charge({
      originAsset: 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      destinationAsset: 'near:mainnet/nep141:1720…33a1',
      destinationRecipient: 'merchant.near',
      refundTo: '0x2527…C317', // merchant origin-chain refund address
      amountOut: '1000000', // exact amount the merchant receives (EXACT_OUTPUT)
      oneClick: { jwt: process.env.ONE_CLICK_JWT },
      store: Store.redis(client), // durable and shared by every instance
    }),
  ],
})
```

Three things the server method needs from its deployment (details under
[Operational notes](#operational-notes)): the **same secret key and realm as
`Mppx.create()`**, a **durable store shared by every instance**, and a **rate
limiter in front of paid routes**.

Client (it pays before delivery, so `policy.maxAmountIn` is its safety surface):

```ts
import { Mppx } from 'mppx/client'
import { nearintents } from '@defuse-protocol/nearintents-mpp-sdk/client'

const mppx = Mppx.create({
  // Presents the same credential again while the server answers 503/504.
  fetch: nearintents.resume(),
  methods: [
    nearintents.charge({
      walletClient, // viem WalletClient (+ public actions) for eip155 origins
      policy: {
        allowedOriginNetworks: ['eip155:42161'],
        maxAmountIn: { 'eip155:42161/erc20:0xaf88…5831': '5000000' },
      },
    }),
  ],
})
const response = await mppx.fetch('https://api.example.com/paid-resource')
```

**Use `nearintents.resume()`, and never call `mppx.fetch()` again for a
purchase that answered 503 or 504.** While a deposit is still settling the
server answers 503 or 504 and consumes nothing. A new `mppx.fetch()` for the
resource is a new purchase: it is given a new deposit address and pays a
second time. `resume()` sends the same credential again while the answer is
503 or 504, for as long as the deposit can still settle: until the challenge's
deposit deadline plus its time estimate (about 20 minutes for the Arbitrum
example, about 2 hours for the Bitcoin one), and never longer than
`maxDurationMs` (4 hours by default), which a server cannot extend. Any other
5xx gets 10 attempts. `attempts` sets a hard cap instead, and aborting the
request's `signal` ends it at once. If it returns a 5xx, keep the credential:
it is the only way to redeem that deposit.

A deposit can take longer to settle than the challenge's `expires`. The
server then answers `payment-expired` with a challenge for the same deposit
address, and `resume()` presents the same hash on that challenge: nothing is
paid again, and an mppx `Budget` counts the deposit once.

Non-EVM origins (BTC, Solana, …) pay via the `sendDeposit` callback. It sends
the deposit and resolves with the transaction hash, and it can resolve as soon
as the deposit is sent: until 1Click has seen the deposit the server answers
504, and `resume()` presents the hash again. Wait for the outcome first only
where a sent transaction can still fail, and reject if it did.

**Once a deposit is sent, `sendDeposit` must not reject with an ordinary
error.** The client forgets a deposit address whose payment was rejected, so
trying again on the same 402 pays that address a second time, and an mppx
`Budget` does not count the first deposit. To fail the request for a deposit
that was sent (you waited and cannot tell whether it will land), reject with
mppx's `Errors.BroadcastOutcomeUnknownError({ transactionHash })`: the client
keeps the hash for that address and mppx counts the spend. Its
`transactionHash` is typed as an EVM hash, so cast any other format. The
built-in wallet does this by itself.

To present the hash of a deposit you sent yourself, keep the 402 you paid and
build the credential for that challenge. Every 402 carries its own deposit
address, so `mppx.fetch(url, { context: { hash } })` would present the hash
against a different address:

```ts
import { Challenge, Credential } from 'mppx'

const paymentRequired = await fetch(url) // 402: shows the address to pay
// …check its terms, send the deposit, wait for it to confirm…
const authorization = Credential.serialize(
  Credential.from({
    challenge: Challenge.fromResponse(paymentRequired),
    payload: { type: 'hash', hash },
  }),
)
const response = await nearintents.resume()(url, { headers: { authorization } })
```

A hash presented after `expires` is answered `payment-expired` with a
challenge for the same address; `resume()` presents the hash on that
challenge for you.

**A client that pays by itself must set `policy.maxAmountIn`.** The client
cannot authenticate a challenge: whatever server it fetches from names the
asset, the amount and the address, and the client pays before delivery. So
`nearintents.charge()` refuses to be built with `walletClient` or
`sendDeposit` and no `maxAmountIn`, and it refuses a challenge whose currency
has no entry. The other checks (allowed origin networks and assets, the
expected destination leg, `expectedRefundTo`) run when you configure them.
The client always schema-validates the challenge and never pays past
`expires` or past the deposit deadline. A client that only presents hashes of
deposits you sent yourself needs no policy.

The cap bounds each deposit, not their sum: one `fetch` can be asked to pay up
to three times. For a cumulative limit, give the mppx client a `Budget`:

```ts
import { Budget, Mppx } from 'mppx/client'

const budget = Budget.create({
  // `network` is the method name; `asset` is the challenge's `currency`,
  // exactly as the server sends it (case included).
  total: { network: 'nearintents', asset: 'eip155:42161/erc20:0xaf88…5831', amount: 5_000_000n },
})
const mppx = Mppx.create({ authorize: budget /* , fetch, methods as above */ })
```

## How it works

1. The server answers an unpaid request with `402` + `WWW-Authenticate:
   Payment` whose `request` carries a unique, single-use **1Click deposit
   address** as `recipient`, the origin-chain leg the client pays (`amount`,
   `currency`), and the merchant's destination leg in `methodDetails`.
2. The client pays the source asset on its origin chain and retries with the
   confirmed transaction hash as a `{type: "hash"}` credential.
3. The server verifies the deposit via the 1Click status endpoint, drives the
   cross-chain swap to `SUCCESS`, and returns the resource with a
   `Payment-Receipt` carrying `challengeId`, `originTxHash`, and the
   destination-chain delivery hash.

Quotes use `EXACT_OUTPUT`, so the merchant receives a deterministic amount of
its chosen asset on its chosen chain. 

Note that settlement is not trustless: deposits are custodied by the NEAR Intents 
settlement system for the duration of the swap, with automatic refunds 
to `methodDetails.refundTo` on every non-success outcome. 
See the spec's Trust Model section.

## Demo

[`demo/`](demo/README.md) is a browser storefront that runs the real client in
the page: unlock a paid endpoint with an injected EVM wallet on Arbitrum, or
from any Bitcoin wallet by pasting the deposit txid. `pnpm demo:server` +
`pnpm demo:app` (dev), or `pnpm demo:build && pnpm demo:server` (same-origin
production shape).

## Examples

[`examples/client.ts`](examples/client.ts) is a command-line payer for the
demo server ([`demo/server`](demo/server/index.ts)), whose `/api/insight` is
paid from Arbitrum USDC with a 5-minute window and `/api/report` from native
BTC with a 45-minute window. It prints the decoded challenge and pays it, or
leaves without paying when it is given no key and no hash.

```sh
cp .env.example .env            # the secret key and merchant addresses are required
pnpm demo:server                # http://localhost:8402
pnpm example:client             # shows what /api/insight asks for, then asks for a hash
pnpm example:client http://localhost:8402/api/report
```

To execute a real payment (real funds!): set `PRIVATE_KEY` to a funded
Arbitrum account and run `pnpm example:client`, or send the deposit yourself
and paste its hash into the same run (a second run is given a new deposit
address). The client refuses anything beyond its configured
`policy.maxAmountIn` caps.

For operator-only live 1Click smoke testing, `examples/live-oneclick-smoke.ts`
can be run with `pnpm example:live-oneclick-smoke`. It refuses to contact the
live provider unless `LIVE_ONE_CLICK=1`, prints deposit instructions in one
invocation, then polls a separately funded deposit in a second invocation.

## Operational notes

- **Refunds.** A fixed `refundTo` sends non-successful settlements to the
  merchant's origin-chain address; document the off-band recovery policy.
- **Payer refund addresses.** -01 prefers a payer-controlled `refundTo`. Pass
  a resolver that derives it from *authenticated* request context, and fall
  back to the fixed merchant address so clients that send no hint still get a
  402:

  ```ts
  refundTo: async ({ capturedRequest }) =>
    (await payerRefundAddress(capturedRequest)) ?? MERCHANT_REFUND_ADDRESS,
  ```

  The resolved address is signed into the challenge. Never take it from an
  unauthenticated header without validation. Payers pin it with
  `policy.expectedRefundTo`.
- **One quote per request: a rate limiter is mandatory.** Every request
  without a credential mints its own 1Click quote and deposit address, and
  nothing is stored for it. That costs one quote call per 402 (1Click allows
  about 20 per second per egress IP) and adds its latency to each 402. Put a
  rate limiter in front of paid routes. While 1Click is down or throttling,
  the route answers 503 instead of a challenge.
- **The store is a security requirement.** State exists only for presented
  deposits: an in-flight claim and a settled marker per deposit address, and
  a marker per consumed hash. The settled marker is the only barrier against
  a second delivery. On a wiped store, or on an instance with a store of its
  own, a credential that was already served is served again until its
  redemption bound (24 h after its deposit deadline). Use a durable store
  shared by every instance; `Store.memory()` is for tests and single-process
  development.
- **One secret, one realm.** The method authenticates every echoed challenge
  itself, with the key and realm `Mppx.create()` uses. Both read
  `MPP_SECRET_KEY` (and `MPP_REALM`) from the environment by default. If you
  pass `secretKey` or `realm` to `Mppx.create()`, pass the same value to
  `nearintents.charge()`: with a different key or realm every credential is
  refused after the payer has paid. Such a mismatch shows on the first payment
  as a `credential.refused` event with reason `signature` or `realm`.
  `secretKey` accepts an array while a key is being rotated.
- **Change a route's terms only when no payment is in flight.** An echoed
  challenge has to match the route as it is configured now: both assets,
  `destinationRecipient`, `amountOut`, `description`, `externalId`, the
  slippage tolerance and a fixed `refundTo`, besides the key and the realm.
  After a change to any of them, every credential for a challenge issued
  before it is refused, for deposits already made too (`credential.refused`
  with reason `terms`): that payer has paid and is not served.
- **Per-origin expiry.** Size the mppx route `expires` to the origin chain:
  minutes for fast chains, 45–60 minutes for Bitcoin. The example server
  creates the route handler per request so the absolute mppx `expires`
  becomes a rolling window. The deposit deadline requested from 1Click is
  `expires` plus `quoteDeadlineBuffer` (15 minutes by default); it is signed
  into the challenge as `methodDetails.depositDeadline`, and a deposit that
  arrives after it is refunded by 1Click.
- **Late presentation.** A deposit made in time can be presented until 24 h
  after its deposit deadline. Past `expires` the server answers
  `payment-expired` with a challenge for the same address, and the client
  presents the same hash on it. `nearintents.resume()` does that within the
  same `fetch`.
- **Under-deposits are not final.** If a deposit lands below
  `methodDetails.minAmountIn`, 1Click reports `INCOMPLETE_DEPOSIT` and still
  accepts a top-up until the deposit deadline. The server answers
  `payment-insufficient` and settles nothing, so the same credential redeems
  once the address is topped up; after the deadline 1Click refunds the
  deposit. Backend aggregation of several deposits that reach `SUCCESS` is
  honored: any one of the observed origin-chain tx hashes is accepted.
- **Slow settlements.** `verify` holds the connection for at most
  `settlementTimeout` seconds (25 by default), then answers **504**; backend
  unavailability answers **503**, never `verification-failed`. Both carry
  `Retry-After` (5 to 60 seconds, growing with the challenge's time estimate,
  so a slow origin is polled less often), consume nothing, and mean "present
  the same credential again": that is what `nearintents.resume()` does on the
  client. Keep
  `settlementTimeout` below the timeout of any proxy in front of the server,
  so that the server, not the proxy, ends the request: a response the proxy
  cuts off after the deposit settled is lost, and the credential is then
  refused. The default fits under the common 30-second limit (Heroku, AWS API
  Gateway); lower it where the limit is shorter. Where a route's swap usually
  takes longer than the hold (the Arbitrum example settles in 30 to 40
  seconds), a 504 before the 200 is the ordinary path; if the platform in
  front allows longer requests, raise `settlementTimeout` above the usual swap
  time and most payments take one round trip. A request for a deposit that
  another request is already settling also answers 504.
- **Refused credentials.** A credential whose challenge is forged, was issued
  for other terms or another realm, is settled, or is past its redemption
  bound is answered `invalid-challenge`. That 402 carries an unpayable
  placeholder challenge (amount `0`, recipient `unavailable`), not a fresh
  quote: the client asks for the resource again without a credential.
- **After a failed settlement** the immediate 402 repeats the spent address
  (mppx computes the retry challenge before `verify` runs). The SDK client
  never pays an address twice: it presents its hash again, is answered
  `invalid-challenge`, and its next request gets a fresh quote.
- **Known limits.** A response lost after a successful settlement is not
  delivered again: the deposit is settled, and the same credential is then
  refused (the receipt is not stored, because serving it again would replay
  the resource). A real deposit that 1Click never lists among the observed
  transactions cannot be redeemed. Origins that need a deposit memo (Stellar)
  and XRP are not supported, and origins that 1Click bridges through HOT have
  not been verified. A credential's `source` is whatever the client states:
  the server does not verify it.
- **Upgrading from 0.5.x.** Challenges issued by 0.5.x carry no
  `depositDeadline` and are refused; deploy when no payment is in flight.
  `expiresWindow` and `storeKeyPrefix` are gone, `store` and `amountOut` are
  required, and the server needs the secret key (see above).
- **Trust model.** Settlement is not trustless: for the duration of the swap
  the deposit is custodied by the NEAR Intents settlement system
  (`methodDetails.settlementBackend: "near-intents"`), which either delivers
  the destination asset to the merchant or refunds the deposit. Comparable to
  entrusting a payment processor with a transfer; agents applying per-method
  risk policies can key off the `method` and `settlementBackend` fields.  
- **Idempotency.** Settlement is atomic per deposit address when the
  configured store is atomic. The application still owns `Idempotency-Key`
  handling for protected POST side effects; do not treat payment replay
  protection as response-body idempotency.

## Observability

The library never logs on its own. Merchant-side visibility comes from two
layers:

```ts
const method = nearintents.charge({
  // in-flight settlement progress (structured events → your logger):
  // quote.minted / deposit.submitted / settlement.status /
  // settlement.terminal / settlement.suspended / receipt.issued /
  // credential.refused
  onEvent: (event) => logger.info(event),
  /* … */
})

const mppx = Mppx.create({ methods: [method] })
// outcome-level events, from mppx itself:
mppx.on('payment.success', ({ receipt }) => logger.info(receipt))
mppx.on('payment.failed', ({ error }) => logger.warn(error.type, error.message))
```

`settlement.suspended` (backend unavailable, settlement timeout, or a deposit
that is still incomplete) means the credential was **not** consumed and the
client will re-present it. `settlement.terminal` is reported once per deposit,
by the request that settles it, and carries `swapped`: on a `SUCCESS` with
`swapped: false` 1Click kept the deposit without paying the merchant, and no
receipt is issued. `credential.refused` says why an echoed challenge was not
accepted (`signature`, `realm`, `terms`, `deadline`, `settled`).
`quote.minted` reports the 1Click asset ids the configured assets resolved to.
The demo server wires `onEvent` to the console, so `pnpm demo:server` shows
each payment progressing live. Everything the events
carry (deposit addresses, tx hashes) is public on-chain data.

## Advanced: the settlement core

The spec's server steps 7 ("verify deposit") and 8 ("submit + await swap
finality") are implemented *inside* the method's `verify()`. Merchants never
call them directly, and the safety rails (an in-flight claim per deposit
address, an atomic settled marker, consume-on-terminal, release-on-5xx) live
in that sequence. This package uses
**status observation** (spec §Verification step 3, second mode): 1Click
detecting a qualifying deposit *is* the origin-chain verification, and on
`SUCCESS` the presented `payload.hash` must appear among the backend's
observed `originChainTxHashes`. Direct per-chain RPC verification is a
possible future hardening hook, deliberately not part of v1.

For advanced integrations (custom settlement flows, background workers, ops
tooling), the underlying 1Click client is exported as the `OneClick`
namespace: `quote`, `submitDeposit`, `getStatus`, `pollToTerminal`,
`matchesOriginTx`, `destinationTxHash`, `terminalError`, plus the CAIP-19 ↔
1Click asset mapping (`createAssetMap`). If you drive settlement yourself you
also own replay protection.

## Spec

The normative wire contract is
[`docs/spec/draft-nearintents-charge-01.md`](docs/spec/draft-nearintents-charge-01.md)
(registered in
[`tempoxyz/mpp-specs`](https://github.com/tempoxyz/mpp-specs) under
`specs/methods/nearintents/`). Conformance vectors in
[`test/vectors.test.ts`](test/vectors.test.ts) are generated through mppx
primitives from the spec's examples.

### Deviations from draft-01 (pending a spec update)

- A `SUCCESS` status needs swap evidence (an output amount and a non-empty
  intent hash), because 1Click can report `SUCCESS` for a deposit it never
  swapped. With no output amount, no intent hash and no destination hash, the
  deposit can never pay: the credential is refused with `payment-insufficient`,
  and the deposit is spent and its hash consumed. Any other `SUCCESS` without
  full evidence answers 503, and the same credential can be presented again.
- The receipt `reference` is the destination-chain transaction hash, or the
  NEAR intent hash when 1Click reports none.
- The in-flight claim is taken on the deposit address, not on `payload.hash`:
  the address is the single-use resource, and one receipt is issued per
  address. A request for an address that is being settled answers 504
  (present again), not a 402. The hash is still consumed on a terminal
  outcome, for as long as a challenge for that deposit can be redeemed.
- `INCOMPLETE_DEPOSIT` is not terminal: 1Click accepts a top-up until the
  deposit deadline, so nothing is settled or consumed.
- `methodDetails.depositDeadline` (ISO 8601) is an added, optional request
  field: the deadline 1Click enforces for the deposit. The server redeems a
  challenge until 24 h after it and refuses a challenge without it.
- A refused credential is answered with an unpayable placeholder challenge
  rather than a fresh one, because the server mints a quote only for a request
  without a credential.
- The 1Click token list is not unique per asset; an entry marked
  `(DEPRECATED)` is never used.
- The server does not cache a challenge and reissue the same `recipient`, as
  §Expiry recommends: every request gets its own deposit address. A shared
  address would let one requester present another's deposit, which is what
  §Challenge Binding rules out.
- A challenge re-issued for a deposit that was already presented (after
  `payment-expired`, or on a 503 or 504) carries a fresh `expires`, which can
  be later than the deposit deadline, for up to 24 h. Do not pay a deposit
  address after its `depositDeadline`; the SDK client refuses to.
- `description` is one of the route terms an echoed challenge must match,
  together with `externalId` and the slippage tolerance. It only decides
  whether the challenge belongs to this route, never what was paid.

## Development

```sh
npx pnpm@11 install   # pnpm pinned via packageManager
pnpm check            # typecheck + lint + tests
```

Tests are **mock-only** (in-process mock 1Click server in
[`test/OneClickMock.ts`](test/OneClickMock.ts)); the suite never calls live
1Click.

Note: this package requires **mppx 0.22.10 exactly**. mppx is a peer
dependency pinned to one version while it is pre-1.0, because its patch
releases have changed behaviour this method relies on; a newer mppx needs a
release of this package that names it.

### Releasing

Releases are automated with [changesets](https://github.com/changesets/changesets):
PRs that change published behavior include one (`pnpm changeset`). On merge to
`main`, the release workflow maintains a "Version Packages" PR; merging *that*
builds and publishes to npm with
[provenance](https://docs.npmjs.com/generating-provenance-statements).

## License

[MIT](LICENSE)
