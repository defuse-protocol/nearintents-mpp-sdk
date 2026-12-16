---
'@defuse-protocol/nearintents-mpp-sdk': patch
---

`nearintents.resume()` now redeems a deposit whose challenge expired while it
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
