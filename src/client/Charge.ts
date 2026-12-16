import { Challenge, Credential, Errors, Expires, Method, z } from 'mppx'

import * as Methods from '../Methods.js'
import * as Types from '../Types.js'

const forgetAfterMs = 24 * 60 * 60 * 1000
const evmAddress = /^0x[0-9a-fA-F]{40}$/

/**
 * Creates a `nearintents` charge method for usage on the client.
 *
 * The client pays before delivery, so the spec's client-side MUSTs are
 * enforced as assertions: the challenge request is schema-validated, `expires`
 * is refused when passed, and the configured payment policy (allowed origin
 * networks/assets, per-asset `maxAmountIn` caps, expected destination leg) is
 * checked before any deposit is made.
 *
 * The deposit itself is provided one of three ways (first match wins):
 * 1. `context.hash` — the deposit was already broadcast; present its tx hash.
 * 2. `sendDeposit` — a callback that sends the origin-chain deposit and
 *    resolves with its tx hash (bring-your-own-chain).
 * 3. `walletClient` (config or context) — built-in EVM broadcast for
 *    `eip155:*` origins (native transfers and ERC-20 `transfer`); any viem
 *    WalletClient extended with public actions satisfies the interface.
 *
 * A method instance pays each deposit address (and memo) at most once per
 * payer: a later challenge for the same address re-presents the first
 * deposit's hash. After a non-success terminal, the server's retry challenge
 * can still carry the spent quote, which mppx's fetch would otherwise pay
 * again. The payer is the wallet's account for the built-in broadcast and the
 * instance itself for `sendDeposit`; a wallet without an account address is
 * not tracked. This holds only within one instance, so keep one for the life
 * of the payer's session. A deposit is forgotten 24 hours after the latest
 * `expires` of a challenge for it, long after any quote for it has expired.
 *
 * @example
 * ```ts
 * import { Mppx } from 'mppx/client'
 * import { nearintents } from '@defuse-protocol/nearintents-mpp-sdk/client'
 *
 * const mppx = Mppx.create({
 *   methods: [
 *     nearintents.charge({
 *       walletClient,
 *       policy: {
 *         allowedOriginNetworks: ['eip155:42161'],
 *         maxAmountIn: { 'eip155:42161/erc20:0xaf88…5831': '5000000' },
 *       },
 *     }),
 *   ],
 * })
 * const response = await mppx.fetch('https://api.example.com/paid-resource')
 * ```
 */
export function charge(parameters: charge.Parameters = {}) {
  // The client pays before delivery, to an address and for an amount the
  // server names, and it cannot authenticate a challenge. A client that
  // broadcasts by itself therefore needs a cap on what a server can ask for.
  if ((parameters.walletClient || parameters.sendDeposit) && !parameters.policy?.maxAmountIn)
    throw new Error(
      'nearintents-mpp-sdk: a client that pays by itself (walletClient or sendDeposit) needs policy.maxAmountIn: without a cap it pays whatever amount of whatever asset a server asks for.',
    )

  // ponytail: in-memory and per instance; persist it if a client must survive restarts.
  const deposits = new Map<string, { hash: Promise<string>; until: number }>()
  let nextSweep = 0

  return Method.toClient(Methods.charge, {
    context: z.object({
      /** Tx hash of an already-broadcast deposit (push mode, bring-your-own-broadcast). */
      hash: z.optional(z.string()),
      /** Per-request EVM wallet client (overrides the configured one). */
      walletClient: z.optional(z.custom<charge.EvmWalletClient>()),
    }),

    canHandleChallenge({ challenge }) {
      if (challenge.method !== Types.paymentMethod || challenge.intent !== Types.chargeIntent)
        return false
      const parsed = Types.ChargeRequestSchema.safeParse(challenge.request)
      if (!parsed.success) return false
      try {
        assertPolicy(parameters.policy, parsed.data)
        return true
      } catch {
        return false
      }
    },

    async createCredential({ challenge, context }) {
      // Spec §Amount and Asset Verification: decode and verify the challenge
      // request before paying; never rely on `description`.
      const request = Types.ChargeRequestSchema.parse(challenge.request)
      // Spec §Expiry: MUST NOT broadcast a deposit after `expires`.
      Expires.assert(challenge.expires, challenge.id)
      assertPolicy(parameters.policy, request)

      const walletClient = context?.walletClient ?? parameters.walletClient
      const hash = await (() => {
        if (context?.hash) return context.hash
        const pay = async () => {
          // A wallet passed per request is not paid from without a cap either.
          if ((parameters.sendDeposit || walletClient) && !parameters.policy?.maxAmountIn)
            throw new PolicyError('no policy.maxAmountIn cap is configured for this client')
          // A deposit that arrives after the deadline 1Click enforces is
          // refunded, not swapped, whatever `expires` a re-issued challenge has.
          if (request.methodDetails.depositDeadline)
            Expires.assert(request.methodDetails.depositDeadline, challenge.id)
          if (parameters.sendDeposit) return parameters.sendDeposit({ challenge, request })
          if (walletClient) return broadcastEvmDeposit(walletClient, request)
          throw new Error(
            'nearintents-mpp-sdk: no way to pay — provide context.hash, a sendDeposit callback, or a walletClient.',
          )
        }
        const payer = parameters.sendDeposit ? '' : walletClient?.account?.address.toLowerCase()
        if (payer === undefined) return pay()

        const now = Date.now()
        if (now >= nextSweep) {
          for (const [entryKey, entry] of deposits)
            if (entry.until <= now) deposits.delete(entryKey)
          nextSweep = now + 60_000
        }

        const key = JSON.stringify([
          payer,
          request.methodDetails.originNetwork,
          request.recipient,
          request.methodDetails.depositMemo ?? null,
        ])
        const until = Math.max(now, Date.parse(challenge.expires ?? '') || now) + forgetAfterMs
        const paid = deposits.get(key)
        if (paid && paid.until > now) {
          paid.until = Math.max(paid.until, until)
          return paid.hash
        }
        const entry = { hash: pay(), until }
        deposits.set(key, entry)
        // Keep a sent deposit's hash; forget anything else so it can be retried.
        entry.hash.catch((error) => {
          if (error instanceof Errors.BroadcastOutcomeUnknownError)
            entry.hash = Promise.resolve(error.transactionHash)
          else if (deposits.get(key) === entry) deposits.delete(key)
        })
        return entry.hash
      })()

      const source =
        parameters.source ??
        (walletClient?.account?.address
          ? Types.toSource({
              network: request.methodDetails.originNetwork,
              address: walletClient.account.address,
            })
          : undefined)

      return Credential.serialize(
        Credential.from({
          challenge,
          payload: { type: 'hash', hash },
          ...(source && { source }),
        }),
      )
    },
  })
}

export declare namespace charge {
  /**
   * Payment policy — the client's safety surface (it pays before delivery).
   * Every configured list is an allowlist; `maxAmountIn` entries double as a
   * currency allowlist when present.
   */
  type Policy = {
    /** CAIP-2 origin networks the client is willing to pay on. */
    allowedOriginNetworks?: readonly string[] | undefined
    /** CAIP-19 source assets the client is willing to pay with. */
    allowedCurrencies?: readonly string[] | undefined
    /**
     * Per-asset deposit caps in base units, keyed by CAIP-19 id. When set,
     * a challenge whose `currency` has no entry is refused. Required for a
     * client that pays by itself (`walletClient` or `sendDeposit`). A cap
     * bounds each deposit, not their sum: one `fetch` can be asked to pay up
     * to three times, so use an mppx `Budget` (`authorize`) for a cumulative
     * limit.
     */
    maxAmountIn?: Record<string, string> | undefined
    /** Expected merchant destination leg; mismatches are refused. */
    expectedDestination?:
      | {
          destinationAsset?: string | undefined
          destinationRecipient?: string | undefined
          amountOut?: string | undefined
        }
      | undefined
    /**
     * Expected origin-chain refund address. When set, the client refuses a
     * challenge whose `methodDetails.refundTo` differs. When unset, the client
     * accepts the merchant's refund address and its disclosed refund policy.
     */
    expectedRefundTo?: string | undefined
  }

  /**
   * Minimal EVM wallet surface for the built-in `eip155:*` deposit broadcast.
   * A viem `WalletClient` created with `account` and `chain` (so both default
   * per call) and extended with public actions satisfies it;
   * `waitForTransactionReceipt` is optional but strongly recommended — the
   * spec expects a *confirmed* deposit hash.
   */
  type EvmWalletClient = {
    account?: { address: string } | undefined
    chain?: { id: number } | undefined
    sendTransaction: (args: {
      to: `0x${string}`
      value?: bigint | undefined
      data?: `0x${string}` | undefined
    }) => Promise<string>
    waitForTransactionReceipt?:
      | ((args: { hash: `0x${string}` }) => Promise<{
          status?: string | undefined
          transactionHash?: string | undefined
        }>)
      | undefined
  }

  /**
   * Sends the deposit and resolves with its transaction hash. It may resolve
   * as soon as the deposit is sent: until 1Click has seen it the server
   * answers 504, and `resume()` presents the hash again. Wait for the outcome
   * first only where a sent transaction can still fail, and reject if it did.
   *
   * Otherwise reject only when nothing was sent. The client forgets a deposit
   * address whose payment was rejected, so trying again on the same 402 pays
   * that address a second time, and an mppx `Budget` does not count the first
   * deposit. To fail the request for a deposit that was sent, reject with
   * mppx's `Errors.BroadcastOutcomeUnknownError`: the client keeps its hash
   * for that address and mppx counts the spend. Its `transactionHash` is typed
   * as an EVM hash, so cast any other format.
   */
  type SendDeposit = (parameters: {
    challenge: { id: string; expires?: string | undefined }
    request: Types.ChargeRequest
  }) => Promise<string>

  type Parameters = {
    /**
     * Payment policy asserted before every deposit. `maxAmountIn` is required
     * when `walletClient` or `sendDeposit` is set, and for a wallet passed per
     * request.
     */
    policy?: Policy | undefined
    /**
     * Sends the origin-chain deposit and resolves with its tx hash, as soon as
     * it is sent. Once a deposit is sent it must not reject with an ordinary
     * error: see {@link SendDeposit}.
     */
    sendDeposit?: SendDeposit | undefined
    /** EVM wallet for the built-in `eip155:*` broadcast. */
    walletClient?: EvmWalletClient | undefined
    /** Payer DID for the credential `source` (defaults to did:pkh from the wallet). */
    source?: string | undefined
  }
}

/** @internal */
function assertPolicy(policy: charge.Policy | undefined, request: Types.ChargeRequest): void {
  const { methodDetails } = request

  const expectedRefundTo = policy?.expectedRefundTo
  if (
    expectedRefundTo !== undefined &&
    !Types.addressEqual(methodDetails.originNetwork, expectedRefundTo, methodDetails.refundTo)
  )
    throw new PolicyError('refund address does not match the payer address')

  if (!policy) return

  if (
    policy.allowedOriginNetworks &&
    !policy.allowedOriginNetworks.some((network) =>
      Types.networkEqual(network, methodDetails.originNetwork),
    )
  )
    throw new PolicyError(`origin network ${methodDetails.originNetwork} is not allowed`)

  if (
    policy.allowedCurrencies &&
    !policy.allowedCurrencies.some((asset) => Types.assetEqual(asset, request.currency))
  )
    throw new PolicyError(`currency ${request.currency} is not allowed`)

  if (policy.maxAmountIn) {
    const cap = Object.entries(policy.maxAmountIn).find(([asset]) =>
      Types.assetEqual(asset, request.currency),
    )?.[1]
    if (cap === undefined)
      throw new PolicyError(`currency ${request.currency} has no maxAmountIn entry`)
    if (BigInt(request.amount) > BigInt(cap))
      throw new PolicyError(`amount ${request.amount} exceeds the ${cap} cap for this asset`)
  }

  const expected = policy.expectedDestination
  if (expected) {
    if (
      expected.destinationAsset !== undefined &&
      !Types.assetEqual(expected.destinationAsset, methodDetails.destinationAsset)
    )
      throw new PolicyError('destination asset does not match the expected destination')
    if (
      expected.destinationRecipient !== undefined &&
      expected.destinationRecipient !== methodDetails.destinationRecipient
    )
      throw new PolicyError('destination recipient does not match the expected destination')
    if (expected.amountOut !== undefined && expected.amountOut !== methodDetails.amountOut)
      throw new PolicyError('amountOut does not match the expected destination')
  }
}

/** @internal Policy violations map to invalid-payload problems client-side. */
class PolicyError extends Errors.PaymentError {
  override readonly name = 'PolicyError'
  readonly title = 'Payment Policy Violation'
  readonly type = 'https://paymentauth.org/problems/invalid-payload'

  constructor(reason: string) {
    super(`Payment policy violation: ${reason}.`)
  }
}

/** @internal Broadcasts the deposit for `eip155:*` origins and returns the confirmed hash. */
async function broadcastEvmDeposit(
  walletClient: charge.EvmWalletClient,
  request: Types.ChargeRequest,
): Promise<string> {
  const currency = Types.parseCaip19(request.currency)
  if (currency.chain.namespace !== 'eip155')
    throw new Error(
      `nearintents-mpp-sdk: the built-in wallet broadcast only supports eip155 origins (got ${request.methodDetails.originNetwork}); use sendDeposit or context.hash.`,
    )
  if (request.methodDetails.depositMemo != null)
    throw new Error('nearintents-mpp-sdk: EVM deposits cannot carry a deposit memo.')

  const expectedChainId = Number(currency.chain.reference)
  if (walletClient.chain?.id !== expectedChainId)
    throw new Error(
      `nearintents-mpp-sdk: wallet is on chain ${walletClient.chain?.id ?? 'unknown'} but the challenge origin is eip155:${expectedChainId}.`,
    )

  // The calldata below is hand-encoded: every field must fit its ABI slot.
  const amount = BigInt(request.amount)
  if (!evmAddress.test(request.recipient))
    throw new Error(
      `nearintents-mpp-sdk: deposit address ${request.recipient} is not a 20-byte EVM address.`,
    )
  if (amount >= 2n ** 256n)
    throw new Error(`nearintents-mpp-sdk: amount ${request.amount} does not fit in a uint256.`)
  const recipient = request.recipient as `0x${string}`
  const token = Types.decodeAssetReference(currency.assetReference)
  if (
    currency.assetNamespace !== 'slip44' &&
    (currency.assetNamespace !== 'erc20' || !token || !evmAddress.test(token))
  )
    throw new Error(
      `nearintents-mpp-sdk: the built-in wallet broadcast pays native coins (slip44) and erc20 tokens at a 20-byte address only (got ${request.currency}).`,
    )

  // account/chain are intentionally omitted — the wallet's own defaults apply
  // (and the chain-id assertion above already pinned the network).
  const hash = await (async () => {
    if (currency.assetNamespace === 'slip44')
      return walletClient.sendTransaction({ to: recipient, value: amount })
    // ERC-20 transfer(address,uint256) calldata — 0xa9059cbb + padded args.
    const data =
      `0xa9059cbb${recipient.slice(2).toLowerCase().padStart(64, '0')}${amount.toString(16).padStart(64, '0')}` as `0x${string}`
    return walletClient.sendTransaction({ to: token as `0x${string}`, data })
  })()

  // Present a *confirmed* hash when the client can wait for inclusion.
  if (!walletClient.waitForTransactionReceipt) return hash
  let receipt: { status?: string | undefined; transactionHash?: string | undefined }
  try {
    receipt = await walletClient.waitForTransactionReceipt({ hash: hash as `0x${string}` })
  } catch (error) {
    // Sent, outcome unknown: mppx keeps counting it against the caller's
    // spending limits, and the next challenge for this address presents it.
    throw new Errors.BroadcastOutcomeUnknownError({
      cause: error,
      transactionHash: hash as `0x${string}`,
    })
  }
  if (receipt.status && receipt.status !== 'success')
    throw new Error(`nearintents-mpp-sdk: deposit transaction ${hash} reverted.`)
  // A wallet speed-up mines a replacement under a new hash.
  return receipt.transactionHash ?? hash
}

/**
 * Wraps a fetch so that a request carrying a Payment credential is sent
 * again, unchanged, while the server answers 5xx. Pass it to the mppx client
 * as its `fetch`:
 *
 * ```ts
 * const mppx = Mppx.create({ fetch: nearintents.resume(), methods: [nearintents.charge(...)] })
 * ```
 *
 * A `nearintents` server answers 503 or 504 while a paid deposit is still
 * settling and consumes nothing, so the same credential stays good. Without
 * this, the caller sees the 5xx, and a new `mppx.fetch()` for the resource
 * starts a new purchase at a new deposit address: the payer pays twice.
 * On 503 and 504 it keeps presenting until the deposit can no longer settle:
 * the deposit deadline in the credential's challenge plus its time estimate
 * (minutes for a fast chain, hours for Bitcoin), and never longer than
 * `maxDurationMs`, which the server cannot extend. Any other 5xx gets 10
 * attempts. Aborting the request's `signal` ends it at once. If it returns a
 * 5xx, keep the credential: it is the only way to redeem that deposit.
 *
 * A credential whose challenge has expired is answered `payment-expired` with
 * a challenge for the same deposit address. The wrapper presents the same hash
 * on that challenge, at most ten times; nothing is paid again. Because it does
 * so below mppx's fetch loop, an mppx `Budget` counts the deposit once.
 */
export function resume(
  fetch: typeof globalThis.fetch = globalThis.fetch,
  options: resume.Options = {},
): typeof globalThis.fetch {
  const {
    attempts,
    delayMs = 5_000,
    maxDelayMs = 60_000,
    maxDurationMs = 4 * 60 * 60 * 1000,
  } = options
  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    for (const [name, value] of new Headers(init?.headers)) headers.set(name, value)
    const paid =
      headers.has('payment-authorization') ||
      /(^|,)\s*Payment\s+\S/i.test(headers.get('authorization') ?? '')
    // The challenge says how long the deposit can still settle; the client's
    // own ceiling, counted from this first send, bounds what a server can ask.
    const header = headers.has('payment-authorization') ? 'payment-authorization' : 'authorization'
    const until = Math.min(settlesBy(headers.get(header)), Date.now() + maxDurationMs)
    let followed = 0
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(input instanceof Request ? input.clone() : input, init)
      if (!paid) return response
      if (response.status === 402) {
        // An honest server re-issues a deposit once per `expires` window.
        const more = attempts !== undefined ? attempt < attempts : followed < 10
        const credential = more ? await reissued(response, headers.get(header)) : undefined
        if (!credential) return response
        followed++
        headers.set(header, credential)
        init = { ...init, headers }
        await response.body?.cancel().catch(() => undefined)
        continue
      }
      if (response.status < 500) return response
      const retryAfter = Number(response.headers.get('retry-after'))
      const waitMs = Math.min(retryAfter > 0 ? retryAfter * 1000 : delayMs, maxDelayMs)
      // An explicit `attempts` is a hard cap. Otherwise: at least 10 attempts,
      // and, on the two answers that mean "present again", for as long as the
      // deposit can still settle.
      const settling = response.status === 503 || response.status === 504
      const more =
        attempts !== undefined
          ? attempt < attempts
          : attempt < 10 || (settling && Date.now() + waitMs <= until)
      if (!more) return response
      await response.body?.cancel().catch(() => undefined)
      await wait(waitMs, signal)
    }
  }
}

/**
 * The credential to present after a `payment-expired` answer: the payload that
 * was sent, on the challenge the server re-issued for the same deposit address
 * and memo. It presents a deposit that was already made and pays nothing.
 * Undefined for any other answer, and for a credential of another method.
 */
async function reissued(response: Response, sent: string | null): Promise<string | undefined> {
  try {
    if (!response.headers.get('content-type')?.includes('application/problem+json'))
      return undefined
    const { type } = (await response.clone().json()) as { type?: unknown }
    if (type !== 'https://paymentauth.org/problems/payment-expired') return undefined
    const scheme = sent && Credential.extractPaymentScheme(sent)
    if (!scheme) return undefined
    const { challenge, payload, source } = Credential.deserialize<Types.HashPayload>(scheme)
    if (challenge.method !== Methods.charge.name || challenge.intent !== Methods.charge.intent)
      return undefined
    const paid = challenge.request as Partial<Types.ChargeRequest>
    if (payload?.type !== 'hash' || typeof paid.recipient !== 'string') return undefined
    const offer = Challenge.fromResponseList(response).find((offered) => {
      const request = offered.request as Partial<Types.ChargeRequest>
      return (
        offered.method === challenge.method &&
        offered.intent === challenge.intent &&
        request.recipient === paid.recipient &&
        (request.methodDetails?.depositMemo ?? null) ===
          (paid.methodDetails?.depositMemo ?? null) &&
        Date.parse(offered.expires ?? '') > Date.now()
      )
    })
    if (!offer) return undefined
    const credential = Credential.from({ challenge: offer, payload, ...(source && { source }) })
    return sent.replace(scheme, Credential.serialize(credential))
  } catch {
    return undefined
  }
}

/**
 * When the deposit a credential presents can no longer settle: the deadline
 * 1Click enforces for it, plus the swap's time estimate and a minute of
 * slack. NaN when the credential names no deposit deadline.
 */
function settlesBy(header: string | null): number {
  try {
    const scheme = header && Credential.extractPaymentScheme(header)
    if (!scheme) return Number.NaN
    const { methodDetails } = Credential.deserialize(scheme).challenge
      .request as Partial<Types.ChargeRequest>
    return (
      Date.parse(methodDetails?.depositDeadline ?? '') +
      (methodDetails?.timeEstimate ?? 0) * 1000 +
      60_000
    )
  } catch {
    return Number.NaN
  }
}

/** Resolves after `ms`, or rejects with the signal's reason as soon as it aborts. */
function wait(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const abort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

export declare namespace resume {
  type Options = {
    /**
     * Most times the request is sent in all, as a hard cap. @default at least
     * 10, and on 503 or 504 for as long as the deposit can still settle (the
     * challenge's deposit deadline plus its time estimate), up to
     * `maxDurationMs`
     */
    attempts?: number | undefined
    /** Wait between attempts when the response has no `Retry-After`, in milliseconds. @default 5000 */
    delayMs?: number | undefined
    /** Longest wait between attempts, whatever `Retry-After` asks, in milliseconds. @default 60000 */
    maxDelayMs?: number | undefined
    /**
     * Longest time, from the first send, that it keeps presenting on the
     * challenge's word, in milliseconds. A deposit deadline set by the server
     * cannot extend it; raise it for deposit windows longer than this.
     * @default 14400000 (4 hours)
     */
    maxDurationMs?: number | undefined
  }
}
