# nearintents-mpp-sdk

Reference implementation of the **`nearintents` payment method for MPP**
(Machine Payments Protocol) as a TypeScript package extending
[`mppx`](https://github.com/wevm/mppx). MPP gates HTTP resources behind
payments (`402` + `WWW-Authenticate: Payment`); this method settles them
cross-chain via the **NEAR Intents 1Click Swap API**: the server's 402
challenge carries a unique single-use 1Click deposit address as `recipient`;
the client pays the source asset on its origin chain and presents the tx hash
as a `{type:"hash"}` credential; the server verifies the deposit and drives the
swap to `SUCCESS` (`EXACT_OUTPUT` — the merchant receives an exact amount of
its chosen asset on its chosen chain).

**Normative wire contract:** `docs/spec/draft-nearintents-charge-01.md`
(registered in `tempoxyz/mpp-specs` as `specs/methods/nearintents/`). Tests
cite it.

## Commands

- `npx pnpm@11 install` — pnpm is not installed globally (or use corepack; `packageManager` is pinned)
- `pnpm check:types` / `pnpm lint` / `pnpm test` / `pnpm check` (all three)
- `pnpm build` — tsc to `dist/`

## Layout

- `src/Types.ts` — method consts, CAIP-2/CAIP-19 helpers, request/payload/receipt schemas
- `src/Methods.ts` — the shared `Method.from` definition (`nearintents`/`charge`)
- `src/Errors.ts` — method-specific MPP problem types (`settlement-failed`)
- `src/internal/OneClick.ts` — 1Click settlement core (quote/depositSubmit/status/poll, CAIP-19 ↔ 1Click asset mapping, terminal/error mapping)
- `src/server/Charge.ts` — server `charge()`, stateless at issue time: `mint()` (one wet quote per credential-less request, nothing stored), `redeemable()` (authenticates an echoed challenge: HMAC, realm, route terms, deposit-deadline bound, not settled), route-static stableBinding, verify (in-flight claim per deposit address → status-observation deposit confirmation → poll to terminal → atomic settled marker → extended receipt / mapped problem)
- `src/client/Charge.ts` — client `charge()`: schema + expires + policy assertions, hash credential, built-in EVM broadcast (`walletClient`), `sendDeposit` for non-EVM origins; `resume()`: a fetch wrapper that presents the same credential again while the server answers 5xx, and the same hash on a challenge re-issued after `payment-expired`
- `test/` — mock 1Click server (`OneClickMock.ts`), wire-vector fixtures, e2e
- `examples/` — command-line payer for the demo server (`client.ts`: prints the challenge, then pays it with `PRIVATE_KEY` via viem or with a deposit hash typed into the same run; `pnpm example:client`, env in `.env`) and the manual live-funds harness (`live-oneclick-smoke.ts`)
- `demo/` — browser storefront and the only merchant server in the repo: `demo/server` (two paid routes, `/api/insight` from Arbitrum with a 5-min window and `/api/report` from BTC with a 45-min one, rolling expires via per-request route creation; static serving; Node listener from mppx's `Request.toNodeListener`) and `demo/app` (Vite React **workspace package** — declared in `pnpm-workspace.yaml` — running the real client in-browser: injected-wallet EVM path + manual-hash path). `pnpm demo:server` / `demo:app` / `demo:build`. Note: pnpm's default 24h release-age gate excludes `mppx` (`minimumReleaseAgeExclude`) because we adopt its releases same-day.

## Hard constraints (verified upstream — do not rediscover)

1. **mppx ≥ 0.8.6 is required** — it ships the receipt-extensibility fix
   (wevm/mppx#612: `Receipt.Schema = z.looseObject(shape)`) that lets the
   spec-REQUIRED receipt fields (`challengeId`, `originTxHash`,
   `destinationNetwork`) survive parse/serialize. 0.8.5 and earlier strip
   them. (History: this repo carried `patches/mppx@0.8.5.patch` until 0.8.6
   shipped on 2026-07-07.) mppx is an exact-pinned peer dep (pre-1.0 churn);
   bump devDependency and peerDependency together. A move to a new mppx minor
   has always been a minor release here; a bump within one is a patch. The pin
   is 0.22.10. mppx 0.23 is not adopted: since 0.22.23 it deprecates the
   `verify` server hook (use `validate` + `broadcast`) and marks
   `stableBinding` internal to its own methods; both still work in 0.23.5.
2. **Challenge `expires` is route-static in mppx** (computed before the
   `request` hook runs; the hook cannot set it, and on a credential request it
   is handed the *echoed* `expires`). So every credential-less request mints
   its own quote with deadline = `expires` + `quoteDeadlineBuffer`, nothing is
   cached or stored, and the deadline is signed into the request as
   `methodDetails.depositDeadline`. mppx stamps a fresh `expires` on every
   retry challenge, so a bound on redemption must never be derived from
   `expires`: it is `depositDeadline` + 24 h.
3. **The `request` hook runs on both challenge and credential requests, before
   mppx's own HMAC check, and mppx signs whatever it returns.** On a
   credential request the hook returns the echoed request only after
   `redeemable()` passes (`Challenge.verify` with the secret key, the serving
   realm, this route's static terms, not the placeholder, within the bound,
   address not settled); otherwise it throws `InvalidChallengeError` and mppx
   answers with the unpayable placeholder. Never mint there, never return
   terms this server did not sign. The hook is given neither the key nor the
   realm: `charge()` takes `secretKey` (default `MPP_SECRET_KEY`) and `realm`
   and resolves the realm as mppx does. `realmVariables` mirrors mppx's
   `internal/env.js`: re-check it on every mppx bump.
4. **`stableBinding`** returns route-static terms only (`currency`,
   `destinationAsset`, `destinationRecipient`, `amountOut`); placeholder values
   would break multi-offer dispatch. The quote-specific terms (`recipient`,
   `amount`, `refundTo`, `depositDeadline`) are bound by the challenge HMAC,
   which `redeemable()` verifies.
5. **Replay protection is three mppx claim markers**, written only for
   presented deposits (`Store.tryClaim` / `releaseClaim`, never hand-rolled):
   an owned in-flight claim per deposit address (lease ≈ settlementTimeout +
   60 s, released in `finally`), an atomic **settled** marker per deposit
   address taken on a final outcome (the only winner gets the receipt or the
   terminal error), and a consumed-hash marker. Nothing after the settled
   marker may throw for bookkeeping reasons. `INCOMPLETE_DEPOSIT`, a
   partial-evidence `SUCCESS`, an unlisted hash, an outage and a timeout settle
   nothing. The store must be atomic, durable and shared by every instance:
   without the settled marker a served credential is served again until its
   redemption bound.
6. **Never re-implement mppx core primitives** (challenge HMAC binding, JCS +
   base64url `request` encoding, credential/receipt codecs, middleware). Build
   test fixtures **through these APIs**, never by hand-encoding.
7. **Client-side spec MUSTs are assertions, not docs:** verify
   `amount`/`currency`/`recipient`/`originNetwork` and the destination leg
   before paying; refuse past `expires` and past `methodDetails.depositDeadline`;
   payment policy config (allowed origin networks/assets, `maxAmountIn` cap);
   `source` as `did:pkh`. The client cannot authenticate a challenge, so a
   client that pays by itself (`walletClient`, `sendDeposit`, or a wallet
   passed per request) is refused without `policy.maxAmountIn`; the cap is per
   deposit (an mppx `Budget` bounds the sum). For a deposit that was sent but
   not confirmed, the built-in wallet throws mppx's
   `BroadcastOutcomeUnknownError`: the client keeps its hash and mppx's
   spending limits keep counting it. A `sendDeposit` callback resolves with
   the hash once the deposit is sent, or rejects with that same error; a plain
   rejection after sending lets a retry on the same 402 pay the address twice.
8. **Post-terminal 402 nuance:** mppx computes the retry challenge BEFORE
   `verify` runs, so the 402 returned immediately after a non-success terminal
   echoes the just-spent quote, and mppx's client fetch pays it automatically.
   The client method therefore pays each deposit address (+ memo) at most once
   per payer and method instance, re-presenting the first hash (also after a
   sent deposit whose confirmation wait failed) until 24 h after the latest
   challenge `expires` for that deposit; the server answers
   `invalid-challenge` (with the unpayable placeholder challenge). mppx ≥ 0.22
   clients stop there and the caller's next request gets a fresh quote.
   Covered by the client-fetch-loop tests. After a 503/504 the client must
   present the SAME credential again (`resume()`); a new `mppx.fetch()` is a
   new purchase at a new address. After `payment-expired`, mppx's client
   (≥ 0.23.5) only resends the same credential, and only when the same
   challenge is offered again, so it no longer follows the challenge this
   server re-issues under a new `expires`. `resume()` follows it instead: for
   this method, the same deposit address and memo, an unexpired challenge, at
   most ten times. That presents a deposit and pays nothing, and it keeps an
   mppx `Budget` from authorizing the same deposit twice (on the pinned mppx,
   the client's own loop follows the re-issue and a tight budget refuses it).
   Do not claim support for an mppx version the peer pin does not name.
   mppx ≥ 0.22.4 can rebuild the retry challenge
   after a failed `verify` (`rebuildChallengeOnFailure` on `Method.toServer`,
   which re-runs the `request` hook with a `null` credential). This method does
   not set it, on purpose: it would mint and advertise a new address after
   every error `verify` throws, including the no-payout `SUCCESS`,
   `INCOMPLETE_DEPOSIT` and the retryable 503/504.
9. **Refund ownership is resolved before the wet quote:** `refundTo` accepts a
   fixed address or a per-request resolver. Prefer authenticated payer context;
   the resolved address is included in quote identity + `stableBinding`, and
   clients pin it with `policy.expectedRefundTo`. A raw header is only a
   transport hint—validate, authenticate,
   and rate-limit it. Fixed merchant addresses require off-band recovery terms.
10. **Hash canonicalization is chain-aware:** transaction identifiers compare
    according to the origin chain's canonical encoding. Known hexadecimal
    namespaces compare case-insensitively without an optional `0x` prefix;
    base58/base64 and other chain-native formats remain case-sensitive. Never
    lowercase all store keys.
    A terminal status retires a quote only after the presented hash matches the
    backend-observed origin transaction.

## 1Click essentials

- Base `https://1click.chaindefuser.com`; JWT via `Authorization: Bearer`
  (env `ONE_CLICK_JWT`, server-side only — **never in any challenge field**;
  unauthenticated costs 0.2%).
- `POST /v0/quote` with `dry: false`, `swapType: EXACT_OUTPUT`, and either a
  fixed or payer-resolved origin-chain `refundTo` → unique
  single-use `depositAddress`, `amountIn` (= challenge `amount`),
  `minAmountIn`, `deadline`, `timeEstimate`, `depositMemo?`. The response
  `deadline` can be later than the requested one, but 1Click enforces the
  requested `quoteRequest.deadline` (a deposit after it is refunded), so a
  quote is never issued past the earlier of the two. Every quote the
  server method mints carries `referral: "mpp"` (distribution-channel
  attribution, mirrors the x402 gateway; override via `charge({ referral })`).
- `POST /v0/deposit/submit` `{txHash, depositAddress}` after verification —
  optional, accelerates processing.
- `GET /v0/status/{depositAddress}` → terminal: `SUCCESS | FAILED | REFUNDED |
  INCOMPLETE_DEPOSIT`. Match `payload.hash` against
  `swapDetails.originChainTxHashes` (status-observation is the v1 deposit
  confirmation — no per-chain RPC). `SUCCESS` alone does not prove a swap:
  a receipt needs `amountOut` and a non-empty `intentHashes[0]`. Only the
  exact no-payout signature (`amountOut: null`, no intent hash, no destination
  hash) is final (`payment-insufficient`, deposit spent, hash consumed); any
  other evidence-less `SUCCESS` is a retryable 503 that consumes nothing. Receipt
  `reference` = `destinationChainTxHashes[0]`, else `intentHashes[0]`; never
  `nearTxHashes`, which can hold a bridge mint of unrelated dust.
- Wire uses CAIP-19; 1Click uses `nep141:…` asset ids. Mapping is token-list
  driven (`GET /v0/tokens`) in `internal/OneClick.ts`; compare CAIP-19 by
  parsed components (EVM addresses case-insensitively).
- Error mapping: deposit below `minAmountIn` (`INCOMPLETE_DEPOSIT`) →
  `payment-insufficient` with nothing settled (1Click accepts a top-up until
  the deposit deadline); `FAILED`/`REFUNDED` after a verified deposit →
  `settlement-failed` (the fresh quote comes with the next credential-less
  request); challenge `expires` passed → `payment-expired` from mppx, with the
  same address re-issued; 1Click unavailable or throttling, at quote time or
  during a required check → **5xx with `Retry-After`, never
  `verification-failed`**, and do not settle.

## Guardrails

- Docker is unavailable; tests are **mock-only** (in-process mock 1Click).
  Never call live 1Click from CI or the test suite. The separate
  `pnpm example:live-oneclick-smoke` harness requires `LIVE_ONE_CLICK=1` and is never a
  CI dependency.
- ESM-only, Biome (single quotes, no semicolons), vitest, changesets.
- Published as **`@defuse-protocol/nearintents-mpp-sdk`** with npm provenance.
  Releases flow through changesets: PRs that change published behavior add a
  changeset; the release workflow maintains a "Version Packages" PR whose
  merge builds and publishes via **npm Trusted Publishing** (OIDC — no npm
  token anywhere; the publisher on npmjs.com is bound to this repo, the
  `release.yml` workflow, and the `npm-publish` GitHub environment). The
  defuse-protocol org requires every workflow action pinned to a full-length
  commit SHA.
- **Org hardening (post-incident, 2026-08):** the org Actions policy allows
  GitHub-owned actions only — `release.yml` is first-party-only
  (changesets/action removed 2026-08-24; the version-PR / publish train is
  scripted inline, keep the filename and `npm-publish` environment or the npm
  trusted-publisher binding breaks). An org ruleset also enforces four-eyes on
  every PR to main (`require_last_push_approval` — no solo bypass, ask a
  colleague to approve); the bot-authored "Version Packages" PR is the
  exception the maintainer can approve alone, since the bot is the pusher.

## Definition of done (v1)

- Spec-conformance wire vectors pass (generated through mppx primitives; both
  example origins: Arbitrum USDC and native BTC).
- Mock-1Click e2e green: success path; the non-success outcomes with correct
  problem-type mapping and fresh-quote recovery; replay + concurrency
  invariants (same credential twice → exactly one settlement); a refused
  credential → `invalid-challenge` → fresh quote on the next request.
- `Payment-Receipt` carries `challengeId`, `originTxHash`
  (+ `destinationNetwork`) per the spec's receipt table.
- One real small-amount cross-chain payment against a local merchant server (manual). ✓
- Package published as `@defuse-protocol/nearintents-mpp-sdk` with provenance;
  mpp.dev method-page PR opened. ✓

**Deliberately out of scope for v1** (revisit when a real product endpoint
exists — e.g. the x402/1CS gateway, which shares this settlement core): hosting
a public reference endpoint and the mpp.dev service-directory (`services.ts`) /
MPPScan registration. The directory lists *live* services and implies an
operational commitment (uptime, JWT rotation, merchant reconciliation); a
synthetic demo is the wrong first entry. The demo remains runnable locally
(`pnpm demo:server` + `demo:app`). There is no container image: the
`Dockerfile` was never built anywhere and was removed; write one when hosting
comes into scope.
