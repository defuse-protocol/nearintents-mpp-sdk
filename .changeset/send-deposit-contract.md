---
'@defuse-protocol/nearintents-mpp-sdk': patch
---

Document what a `sendDeposit` callback does once its deposit is sent. No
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
