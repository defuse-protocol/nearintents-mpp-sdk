/**
 * Example client for the `nearintents` payment method.
 *
 * It asks for the resource, prints the 402 challenge and pays THAT challenge:
 * 1. PRIVATE_KEY set  — broadcasts the deposit on Arbitrum via viem, waits
 *                       for confirmation, then presents the hash.
 * 2. Otherwise        — asks for the hash of a deposit you send yourself.
 *                       Press Enter instead to leave without paying (dry run).
 *
 * A deposit address belongs to one challenge: a second run is given a new
 * address, so a hash has to be presented in the run that printed its address.
 *
 * Run:  pnpm example:client [url]           (default http://localhost:8402/premium)
 * Env:  PRIVATE_KEY       0x… key of a funded Arbitrum account (REAL FUNDS)
 */
import { createInterface } from 'node:readline/promises'
import { Challenge, Credential, Receipt } from 'mppx'
import { Mppx } from 'mppx/client'

import { charge, resume } from '../src/client/Charge.js'
import type * as Types from '../src/Types.js'

const url = process.argv[2] ?? 'http://localhost:8402/premium'
const privateKey = process.env.PRIVATE_KEY

const ARB_USDC = 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831'
const BTC = 'bip122:000000000019d6689c085ae165831e93/slip44:0'

async function makeWalletClient() {
  if (!privateKey) return undefined
  const { createWalletClient, http, publicActions } = await import('viem')
  const { privateKeyToAccount } = await import('viem/accounts')
  const { arbitrum } = await import('viem/chains')
  return createWalletClient({
    account: privateKeyToAccount(privateKey as `0x${string}`),
    chain: arbitrum,
    transport: http(),
  }).extend(publicActions)
}

const walletClient = await makeWalletClient()

const method = charge({
  ...(walletClient && { walletClient }),
  policy: {
    allowedOriginNetworks: ['eip155:42161', 'bip122:000000000019d6689c085ae165831e93'],
    // Hard safety caps: refuse any challenge asking for more than this.
    maxAmountIn: {
      [ARB_USDC]: '2000000', // 2 USDC
      [BTC]: '10000', // 10k sats
    },
  },
})

// While a deposit is still settling the server answers 503 or 504. resume()
// presents the same credential again; asking for the resource anew instead
// would start a second purchase at a second deposit address. 120 attempts is
// about 100 minutes at the server's 45-second hold: long enough for a Bitcoin
// deposit to be observed.
const send = resume(fetch, { attempts: 120 })
const mppx = Mppx.create({ fetch: send, methods: [method], polyfill: false })

const paymentRequired = await fetch(url)
if (paymentRequired.status !== 402) {
  console.log(`No payment required (HTTP ${paymentRequired.status}):`, await paymentRequired.text())
  process.exit(0)
}
const challenge = Challenge.fromResponse(paymentRequired)
const request = challenge.request as Types.ChargeRequest
// The checks the client method makes before it pays (asset, network, amount
// cap) also guard a deposit sent by hand: no address is shown if they fail.
if (!method.canHandleChallenge?.({ challenge } as never)) {
  console.error(
    `Refusing: ${request.amount} of ${request.currency} is outside this client's payment policy.`,
  )
  process.exit(1)
}
console.log('402 challenge:')
console.log(`  send      ${request.amount} base units of`)
console.log(`            ${request.currency}`)
console.log(`  to        ${request.recipient}`)
console.log(`  memo      ${request.methodDetails.depositMemo ?? '(none)'}`)
console.log(`  expires   ${challenge.expires}`)
console.log(
  `  merchant receives ${request.methodDetails.amountOut} of ${request.methodDetails.destinationAsset}`,
)
console.log(`  refunds go to ${request.methodDetails.refundTo}`)

let hash: string | undefined
if (!walletClient) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  hash = (await prompt.question('Deposit tx hash (Enter to leave without paying): ')).trim()
  prompt.close()
  if (!hash) process.exit(0)
}

console.log(`Paying for ${url} …`)
let response = paymentRequired
let authorization = ''
// One more round only for a hash presented after `expires`: the server then
// answers payment-expired with the same address under a fresh `expires`.
for (let round = 0; round < 2; round++) {
  authorization = hash
    ? // A deposit that was already sent is presented as is: mppx's client
      // refuses to build a credential once `expires` has passed.
      Credential.serialize(
        Credential.from({
          challenge: Challenge.fromResponse(response),
          payload: { type: 'hash', hash },
        }),
      )
    : await mppx.createCredential(response)
  response = await send(url, { headers: { authorization } })
  const problem = response.status === 402 ? await response.clone().json() : undefined
  if (!String(problem?.type).endsWith('/payment-expired')) break
}

console.log(`HTTP ${response.status}`)
console.log(await response.text())
if (response.status >= 500) {
  // A new run would be given a new deposit address: this credential is the
  // only way to redeem the deposit that was made.
  console.log('Still settling. Present the same credential again later:')
  console.log(`  curl -H 'Authorization: ${authorization}' '${url}'`)
}
if (response.ok) {
  const receipt = Receipt.fromResponse(response) as Types.NearIntentsReceipt
  console.log('Payment-Receipt:')
  console.log(`  challengeId        ${receipt.challengeId}`)
  console.log(`  originTxHash       ${receipt.originTxHash}`)
  console.log(`  reference (dest)   ${receipt.reference}`)
  console.log(`  destinationNetwork ${receipt.destinationNetwork}`)
}
