---
'@defuse-protocol/nearintents-mpp-sdk': minor
---

The client refuses to pay without a spend cap. **Breaking for clients that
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
