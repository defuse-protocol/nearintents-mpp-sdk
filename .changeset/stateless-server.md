---
'@defuse-protocol/nearintents-mpp-sdk': minor
---

The server method is rewritten around a stateless design. **Breaking for every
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
