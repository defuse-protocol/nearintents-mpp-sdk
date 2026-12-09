---
'@defuse-protocol/nearintents-mpp-sdk': patch
---

Adopt mppx 0.22.10: bump the exact dev and peer dependency pin from 0.22.0 so
fresh installs alongside the latest mppx resolve without a peer conflict. The
intervening upstream patch releases add secret key rotation, an opt-in
HTTPS-only mode and store expiry, and change Tempo, Stripe and identity code
this method does not use. This method's own code is unchanged. Consumers must
upgrade mppx to 0.22.10.
