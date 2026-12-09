import { Challenge, Credential, Receipt } from 'mppx'
import { Mppx } from 'mppx/client'

// The demo dogfoods the actual package client straight from source.
import { charge, resume } from '../../../../src/client/Charge.js'
import type * as Types from '../../../../src/Types.js'

export type DecodedChallenge = {
  id: string
  expires: string | undefined
  request: Types.ChargeRequest
}

export type PayOutcome = {
  status: number
  body: unknown
  receipt?: Types.NearIntentsReceipt | undefined
  /** The purchase is not over: the same challenge can be presented again. */
  pending?: boolean | undefined
  problem?: { type?: string; title?: string; detail?: string } | undefined
}

const ARB_USDC = 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831'
const BTC = 'bip122:000000000019d6689c085ae165831e93/slip44:0'
const NEAR_USDC =
  'near:mainnet/nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1'

/** Client-side payment policy — hard caps the demo will never pay beyond. */
export const policy = {
  allowedOriginNetworks: ['eip155:42161', 'bip122:000000000019d6689c085ae165831e93'],
  maxAmountIn: {
    [ARB_USDC]: '2000000', // 2 USDC
    [BTC]: '20000', // 20k sats
  },
} as const

/** Known demo assets for human-readable amounts. */
export function formatAmount(assetId: string, baseUnits: string): string {
  const known: Record<string, { decimals: number; symbol: string }> = {
    [ARB_USDC.toLowerCase()]: { decimals: 6, symbol: 'USDC' },
    [BTC.toLowerCase()]: { decimals: 8, symbol: 'BTC' },
    [NEAR_USDC.toLowerCase()]: { decimals: 6, symbol: 'USDC' },
  }
  const meta = known[assetId.toLowerCase()]
  if (!meta) return `${baseUnits} base units`
  const value = Number(baseUnits) / 10 ** meta.decimals
  return `${value.toLocaleString('en', { maximumFractionDigits: meta.decimals })} ${meta.symbol}`
}

/**
 * The 402 each resource last answered. A deposit address belongs to one
 * challenge, so the challenge the page shows is the one that gets paid and
 * presented: asking again would be answered with a new address.
 */
const shown = new Map<string, Response>()

/** Fetches the resource without paying; decodes the 402 challenge if present. */
export async function probe(
  url: string,
): Promise<{ status: number; challenge?: DecodedChallenge; body?: unknown }> {
  const response = await fetch(url)
  if (response.status !== 402) {
    return { status: response.status, body: await response.json().catch(() => undefined) }
  }
  const challenge = Challenge.fromResponse(response)
  // The checks the client method makes before it pays (asset, network, amount
  // cap) also guard a deposit sent by hand: nothing outside them is shown.
  if (!method.canHandleChallenge?.({ challenge } as never))
    throw new Error("The server asks for a payment outside this page's policy; nothing to pay.")
  shown.set(url, response)
  return {
    status: 402,
    challenge: {
      id: challenge.id,
      expires: challenge.expires,
      request: challenge.request as Types.ChargeRequest,
    },
  }
}

// While a deposit is still settling the server answers 503 or 504; resume()
// presents the same credential again instead of starting a second purchase.
// 120 attempts is about 100 minutes: long enough for a Bitcoin deposit.
const send = resume(globalThis.fetch, { attempts: 120 })

// One client for the page: its method remembers the deposits each wallet made,
// so a retry re-presents a deposit instead of paying its address again.
const method = charge({ policy })
const mppx = Mppx.create({ fetch: send, methods: [method], polyfill: false })

/**
 * Pays the challenge the page is showing through the package's client method:
 * either presenting an already-broadcast tx hash, or broadcasting via the
 * connected EVM wallet.
 */
export async function pay(
  url: string,
  options: {
    hash?: string | undefined
    walletClient?: charge.EvmWalletClient | undefined
  },
): Promise<PayOutcome> {
  let response = shown.get(url) ?? (await fetch(url))
  // One more round only for a hash presented after `expires`: the server then
  // answers payment-expired with the same address under a fresh `expires`.
  for (let round = 0; round < 2 && response.status === 402; round++) {
    const authorization = options.hash
      ? // A deposit that was already sent is presented as is: mppx's client
        // refuses to build a credential once `expires` has passed.
        Credential.serialize(
          Credential.from({
            challenge: Challenge.fromResponse(response),
            payload: { type: 'hash', hash: options.hash },
          }),
        )
      : await mppx.createCredential(response, { walletClient: options.walletClient })
    response = await send(url, { headers: { authorization } })
    const problem = response.status === 402 ? await response.clone().json() : undefined
    if (!String(problem?.type).endsWith('/payment-expired')) break
  }

  if (response.ok) {
    shown.delete(url)
    return {
      status: response.status,
      body: await response.json().catch(() => undefined),
      receipt: Receipt.fromResponse(response) as Types.NearIntentsReceipt,
    }
  }
  const problem = await response.json().catch(() => undefined)
  // The purchase is over on invalid-challenge (settled or refused). Anything
  // else (still settling, deposit incomplete) is presented again against the
  // same address, so the challenge is kept.
  const pending = !String(problem?.type).endsWith('/invalid-challenge')
  if (!pending) shown.delete(url)
  return { status: response.status, body: undefined, problem, pending }
}
