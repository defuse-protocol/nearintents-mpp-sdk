---
'@defuse-protocol/nearintents-mpp-sdk': patch
---

Only a 1Click `SUCCESS` with the exact no-payout signature (no output amount,
no intent hash, no destination hash) is refused for good; any other `SUCCESS`
without full swap evidence, including an empty intent hash, answers a
retryable 503 and spends nothing. The no-payout refusal now states the
deposited amount and that no more funds should be sent to the address. A
cached quote is reused only while half the deadline buffer is still left.
