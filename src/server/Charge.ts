import { Challenge, Errors, Method, Store } from 'mppx'

import {
  SettlementFailedError,
  SettlementTimeoutError,
  SettlementUnavailableError,
} from '../Errors.js'
import * as OneClick from '../internal/OneClick.js'
import * as Methods from '../Methods.js'
import * as Types from '../Types.js'

/** Recipient of the schema-complete placeholder mppx needs at route creation; never quoted. */
const placeholderRecipient = 'unavailable'
/** How long after its deposit deadline a challenge can still be redeemed for a deposit made in time. */
const redeemWindowMs = 24 * 60 * 60 * 1000
/**
 * Where mppx takes the realm from when `Mppx.create()` is given none, in this
 * order (mppx `internal/env.js`). Re-check the list on every mppx bump.
 */
const realmVariables = [
  'MPP_REALM',
  'FLY_APP_NAME',
  'HEROKU_APP_NAME',
  'RAILWAY_PUBLIC_DOMAIN',
  'RENDER_EXTERNAL_HOSTNAME',
  'VERCEL_URL',
  'WEBSITE_HOSTNAME',
]

/** Reads an environment variable the way mppx does (`internal/env.js`), so both resolve the same key and realm. */
function env(name: string): string | undefined {
  try {
    const processEnv = globalThis.process?.env
    if (processEnv) return processEnv[name] || undefined
  } catch {
    // No process.env on this runtime.
  }
  try {
    const deno = (globalThis as { Deno?: { env?: { get?: (name: string) => string | undefined } } })
      .Deno
    if (deno?.env?.get) return deno.env.get(name) || undefined
  } catch {
    // No permission to read the environment.
  }
  return undefined
}

/**
 * Creates a `nearintents` charge method for usage on the server.
 *
 * Every credential-less 402 mints its own wet `EXACT_OUTPUT` quote, so each
 * challenge carries a deposit address (`recipient`) no other requester was
 * given. Nothing is stored at issue time: the HMAC-signed challenge is the
 * record, and a credential is honoured only when its echoed challenge is
 * authentic, was issued by this route under this realm, and is within 24 h of
 * its deposit deadline. State exists only for presented deposits: an
 * in-flight claim and a settled marker per deposit address, and a consumed
 * marker per transaction hash. Verification confirms the deposit by 1Click
 * status observation and issues at most one receipt per deposit address, only
 * for a `SUCCESS` that shows evidence of a swap.
 *
 * Put a rate limiter in front of paid routes (every credential-less request
 * costs a 1Click quote), and use a durable store shared by every instance:
 * the settled marker is the only barrier against a second delivery.
 *
 * @example
 * ```ts
 * import { Mppx } from 'mppx/server'
 * import { nearintents } from '@defuse-protocol/nearintents-mpp-sdk/server'
 *
 * // Both read the HMAC key from MPP_SECRET_KEY.
 * const mppx = Mppx.create({
 *   methods: [
 *     nearintents.charge({
 *       originAsset: 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
 *       destinationAsset: 'near:mainnet/nep141:1720…33a1',
 *       destinationRecipient: 'merchant.near',
 *       refundTo: '0x2527D02599Ba641c19FEa793cD0F9a6e8457C317',
 *       amountOut: '1000000',
 *       oneClick: { jwt: process.env.ONE_CLICK_JWT },
 *       store: Store.redis(redis),
 *     }),
 *   ],
 * })
 * ```
 */
export function charge(parameters: charge.Parameters) {
  const {
    amountOut,
    description,
    destinationAsset,
    destinationRecipient,
    externalId,
    oneClick = {},
    originAsset,
    // Distribution-channel attribution: every 1Click swap minted by this
    // payment method carries the "mpp" referral (mirrors the x402 gateway).
    referral = 'mpp',
    refundTo: refundToOption,
    slippageTolerance = 100,
    store,
  } = parameters
  const secretKey = parameters.secretKey ?? env('MPP_SECRET_KEY') ?? ''
  const configuredRealm = parameters.realm ?? realmVariables.map(env).find(Boolean)

  // Merchant observability: settlement progress is reported as structured
  // events (the library never logs). A throwing handler must not affect
  // payment processing.
  const emit = (event: charge.Event): void => {
    try {
      parameters.onEvent?.(event)
    } catch {
      // Observer errors are the observer's problem.
    }
  }

  // Fail fast on malformed merchant config (throws at construction time).
  const originNetwork = Types.chainOf(originAsset)
  const destinationNetwork = Types.chainOf(destinationAsset)

  if (typeof refundToOption === 'string' && !refundToOption.trim())
    throw new Error('nearintents-mpp-sdk: refundTo must not be empty.')
  if (typeof amountOut !== 'string' || !/^\d+$/.test(amountOut) || /^0+$/.test(amountOut))
    throw new Error('nearintents-mpp-sdk: amountOut must be a positive base-unit integer string.')

  const quoteDeadlineBufferMs = (parameters.quoteDeadlineBuffer ?? 900) * 1000
  const settlementTimeoutMs = (parameters.settlementTimeout ?? 25) * 1000
  const pollIntervalMs = parameters.pollInterval ?? 2000

  assertPositiveFinite('quoteDeadlineBuffer', quoteDeadlineBufferMs)
  assertPositiveFinite('settlementTimeout', settlementTimeoutMs)
  assertNonNegativeFinite('pollInterval', pollIntervalMs)
  if (oneClick.requestTimeoutMs !== undefined)
    assertPositiveFinite('oneClick.requestTimeoutMs', oneClick.requestTimeoutMs)
  if (!Number.isInteger(slippageTolerance) || slippageTolerance < 0 || slippageTolerance > 10_000)
    throw new Error('nearintents-mpp-sdk: slippageTolerance must be an integer from 0 to 10000.')
  if (!secretKey.length)
    throw new Error(
      'nearintents-mpp-sdk: charge() needs the secret key Mppx.create() uses: set MPP_SECRET_KEY, or pass the same secretKey to both.',
    )
  // mppx's owned claims need update(), or a tryClaim paired with releaseClaim.
  if (typeof store?.update !== 'function' || (store.tryClaim && !store.releaseClaim))
    throw new Error(
      'nearintents-mpp-sdk: charge() requires an atomic store (update(), and releaseClaim() beside a custom tryClaim()) for replay protection.',
    )

  // Token list is fetched lazily and re-fetched once on an unresolved asset
  // (the list evolves); a persistent miss is a merchant-config error.
  let assetMapPromise: Promise<OneClick.AssetMap> | undefined
  function getAssetMap(refresh = false): Promise<OneClick.AssetMap> {
    if (!assetMapPromise || refresh) {
      assetMapPromise = OneClick.getTokens(oneClick)
        .then((tokens) => OneClick.createAssetMap(tokens, oneClick))
        .catch((error) => {
          assetMapPromise = undefined
          throw error
        })
    }
    return assetMapPromise
  }

  async function resolveAssetId(caip19Id: string): Promise<string> {
    let assetId = (await getAssetMap()).toAssetId(caip19Id)
    if (!assetId) assetId = (await getAssetMap(true)).toAssetId(caip19Id)
    if (!assetId)
      throw new Error(
        `nearintents-mpp-sdk: asset "${caip19Id}" is not on the 1Click token list — check the merchant configuration (or extend oneClick.networks).`,
      )
    return assetId
  }

  const claimKey = (address: string) => `nearintents-mpp-sdk:claim:${originNetwork}:${address}`
  const settledKey = (address: string) => `nearintents-mpp-sdk:settled:${originNetwork}:${address}`
  const hashKey = (hash: string) =>
    `nearintents-mpp-sdk:hash:${originNetwork}:${OneClick.canonicalTxHash(hash, originNetwork)}`

  async function resolveRefundTo(
    capturedRequest: Method.CapturedRequest | undefined,
  ): Promise<string> {
    const value =
      typeof refundToOption === 'function'
        ? await refundToOption({ capturedRequest, originNetwork })
        : refundToOption
    if (!value?.trim())
      throw new Error(
        'nearintents-mpp-sdk: refundTo resolver returned no address; the server must know the payer refund address before minting an executable quote.',
      )
    return value
  }

  /**
   * The realm mppx signs this request's challenges with, resolved as mppx
   * does; `undefined` when it cannot be known here (standalone verification
   * without a request, where mppx has already checked the realm).
   */
  function servingRealm(capturedRequest: Method.CapturedRequest | undefined): string | undefined {
    if (configuredRealm || !capturedRequest) return configuredRealm
    const { hostname, protocol } = capturedRequest.url
    return /^https?:$/.test(protocol) && hostname ? hostname : 'MPP Payment'
  }

  /** When the redemption of a deposit ends: 24 h after the deadline 1Click enforces for it. */
  const redeemUntil = (methodDetails: Types.MethodDetails) =>
    Date.parse(methodDetails.depositDeadline ?? '') + redeemWindowMs

  /** Mints a wet 1Click quote for one challenge. Nothing is stored. */
  async function mint(refundTo: string, expires: string | undefined): Promise<Types.ChargeRequest> {
    const expiresMs = Date.parse(expires ?? '')
    if (!Number.isFinite(expiresMs))
      throw new Error('nearintents-mpp-sdk: the route must set a challenge `expires`.')

    const [originAssetId, destinationAssetId] = await Promise.all([
      resolveAssetId(originAsset),
      resolveAssetId(destinationAsset),
    ])

    // 1Click enforces the deadline it is asked for: a deposit that arrives
    // after it is refunded, even when the `deadline` of the response is later.
    const requestedDeadlineMs = expiresMs + quoteDeadlineBufferMs
    const { quote } = await OneClick.quote(oneClick, {
      originAsset: originAssetId,
      destinationAsset: destinationAssetId,
      amountOut,
      recipient: destinationRecipient,
      refundTo,
      slippageTolerance,
      deadline: new Date(requestedDeadlineMs).toISOString(),
      referral,
    })

    // Spec §Expiry: `expires` MUST be at or before the quote deadline.
    const deadlineMs = Math.min(requestedDeadlineMs, Date.parse(quote.deadline))
    if (!(deadlineMs >= expiresMs))
      throw new Error(
        `nearintents-mpp-sdk: 1Click quote deadline (${quote.deadline}) is before the challenge expires (${expires}).`,
      )
    const depositDeadline = new Date(deadlineMs).toISOString()

    emit({
      type: 'quote.minted',
      depositAddress: quote.depositAddress,
      amountIn: quote.amountIn,
      minAmountIn: quote.minAmountIn,
      amountOut,
      deadline: depositDeadline,
      timeEstimate: quote.timeEstimate,
      originAssetId,
      destinationAssetId,
    })

    return {
      amount: quote.amountIn,
      currency: originAsset,
      recipient: quote.depositAddress,
      ...(description !== undefined && { description }),
      ...(externalId !== undefined && { externalId }),
      methodDetails: {
        originNetwork,
        destinationNetwork,
        destinationAsset,
        destinationRecipient,
        amountOut,
        minAmountIn: quote.minAmountIn,
        depositMemo: quote.depositMemo ?? null,
        slippageTolerance,
        timeEstimate: quote.timeEstimate,
        refundTo,
        depositDeadline,
        settlementBackend: Types.settlementBackend,
        credentialTypes: [...Types.credentialTypes],
      },
    }
  }

  /**
   * Returns the request of an echoed challenge when a credential for it may
   * be verified: this server signed it (mppx runs the request hook before
   * its own HMAC check and signs whatever the hook returns, so the hook must
   * authenticate first), for this realm and this route's terms, its deposit
   * deadline is set and less than 24 h past, and its deposit address is not
   * settled.
   */
  async function redeemable(
    challenge: Challenge.Challenge,
    capturedRequest: Method.CapturedRequest | undefined,
  ): Promise<Types.ChargeRequest | undefined> {
    // A refusal is silent for the payer's client; the merchant sees why.
    const refuse = (reason: charge.Refusal) => {
      emit({ type: 'credential.refused', challengeId: challenge.id, reason })
      return undefined
    }
    if (challenge.method !== Methods.charge.name || challenge.intent !== Methods.charge.intent)
      return refuse('method')
    if (!Challenge.verify(challenge, { secretKey })) return refuse('signature')
    const realm = servingRealm(capturedRequest)
    if (realm !== undefined && challenge.realm !== realm) return refuse('realm')
    const parsed = Methods.charge.schema.request.safeParse(challenge.request)
    if (!parsed.success) return refuse('terms')
    const { currency, methodDetails, recipient } = parsed.data
    if (
      currency !== originAsset ||
      parsed.data.description !== description ||
      parsed.data.externalId !== externalId ||
      methodDetails.destinationAsset !== destinationAsset ||
      methodDetails.destinationRecipient !== destinationRecipient ||
      methodDetails.amountOut !== amountOut ||
      methodDetails.slippageTolerance !== slippageTolerance ||
      (typeof refundToOption === 'string' && methodDetails.refundTo !== refundToOption)
    )
      return refuse('terms')
    // An absolute bound signed into the request: mppx stamps a fresh `expires`
    // on every retry challenge, so a bound derived from it would never end.
    // The placeholder below has no deposit deadline, so it is never redeemable.
    if (!(redeemUntil(methodDetails) > Date.now())) return refuse('deadline')
    if (await store.get(settledKey(recipient))) return refuse('settled')
    return parsed.data
  }

  return Method.toServer<typeof Methods.charge, charge.Defaults>(Methods.charge, {
    // Schema-complete placeholder: mppx parses `{ ...defaults, ...route }` when
    // a route is created. The request hook replaces it on every real path;
    // it is serialized only in the challenge of an answer that refuses a
    // credential or reports a 1Click outage (the hook throws a PaymentError).
    defaults: {
      amount: '0',
      currency: originAsset,
      recipient: placeholderRecipient,
      ...(description !== undefined && { description }),
      ...(externalId !== undefined && { externalId }),
      methodDetails: {
        originNetwork,
        destinationNetwork,
        destinationAsset,
        destinationRecipient,
        amountOut,
        minAmountIn: '0',
        depositMemo: null,
        slippageTolerance,
        refundTo: typeof refundToOption === 'string' ? refundToOption : 'payer-supplied',
        settlementBackend: Types.settlementBackend,
        credentialTypes: [...Types.credentialTypes],
      },
    } as charge.Defaults,

    // Route-static terms only; mppx uses them to dispatch a credential among
    // several nearintents offers. The quote-specific terms (recipient,
    // amount, refundTo, depositDeadline) are bound by the challenge HMAC,
    // which `redeemable` verifies before the request hook echoes them.
    stableBinding({ currency, methodDetails }) {
      return {
        currency,
        destinationAsset: methodDetails.destinationAsset,
        destinationRecipient: methodDetails.destinationRecipient,
        amountOut: methodDetails.amountOut,
      }
    },

    async request({ capturedRequest, credential, expires, request }) {
      // One charge() per price: a price set on the route would be ignored.
      const routeAmountOut = (request.methodDetails as Partial<Types.MethodDetails> | undefined)
        ?.amountOut
      if (routeAmountOut !== amountOut)
        throw new Error(
          `nearintents-mpp-sdk: a route-level methodDetails.amountOut (${routeAmountOut}) is not supported; create one charge() per price.`,
        )

      // Credential-bearing request: the route request is the echoed one, or
      // nothing. Never mint here (`expires` is the echoed value on this path,
      // not the one mppx stamps on the retry challenge) and never return
      // terms this server did not sign.
      if (credential) {
        const echoed = await redeemable(credential.challenge, capturedRequest)
        if (echoed) return echoed
        throw new Errors.InvalidChallengeError({
          id: credential.challenge.id,
          reason:
            'no redeemable deposit for this challenge; request the resource again without a credential',
        })
      }

      try {
        return await mint(await resolveRefundTo(capturedRequest), expires)
      } catch (error) {
        // No quote, no challenge: a 1Click outage or 429 answers 503.
        if (error instanceof OneClick.OneClickUnavailableError)
          throw new SettlementUnavailableError({
            reason: `${error.message}; request the resource again later`,
          })
        throw error
      }
    },

    async verify({ credential, envelope }) {
      const { challenge } = credential
      const { hash } = credential.payload

      // The request hook ran this check already on a route; standalone
      // verification reaches verify() without it.
      const request = await redeemable(challenge, envelope?.capturedRequest)
      if (!request)
        throw new Errors.InvalidChallengeError({
          id: challenge.id,
          reason: 'no redeemable deposit for this challenge',
        })
      const { externalId, methodDetails, recipient } = request
      const depositMemo = methodDetails.depositMemo ?? undefined
      // How soon to present again after a 503 or 504: 5 to 60 seconds. A slow
      // origin is asked back less often, so its settlement costs fewer polls.
      const retryAfter = Math.min(
        60,
        Math.max(5, Math.ceil((methodDetails.timeEstimate ?? 0) / 20)),
      )

      // Spec §Verification step 2: a hash consumed by a terminal settlement
      // is never accepted again.
      if (await store.get(hashKey(hash)))
        throw new Errors.CredentialReplayedError({
          reason: 'transaction hash has already been used',
        })

      // Spec §Verification step 5: in-flight claim, on the deposit address
      // (the single-use resource), owned by this request. The lease covers
      // the settlement budget; a lapsed lease cannot yield a second receipt
      // because settlement below is an atomic transition.
      const owner = crypto.randomUUID()
      const leaseUntil = Date.now() + settlementTimeoutMs + 60_000
      if (!(await Store.tryClaim(store, claimKey(recipient), leaseUntil, owner)))
        throw new SettlementTimeoutError({ retryAfter })

      try {
        // Spec §Settlement step 1: notify the backend (optional accelerator;
        // status observation below is authoritative, so failures are benign).
        const accepted = await OneClick.submitDeposit(oneClick, {
          txHash: hash,
          depositAddress: recipient,
          ...(depositMemo !== undefined && { memo: depositMemo }),
        }).then(
          () => true,
          () => false,
        )
        emit({ type: 'deposit.submitted', depositAddress: recipient, originTxHash: hash, accepted })

        // Spec §Settlement step 2 + §Verification step 3: poll to a terminal
        // status; the backend detecting a deposit at `recipient` IS the
        // deposit confirmation (status-observation mode).
        const status = await OneClick.pollToTerminal(oneClick, {
          depositAddress: recipient,
          ...(depositMemo !== undefined && { depositMemo }),
          timeoutMs: settlementTimeoutMs,
          intervalMs: pollIntervalMs,
          onStatus: (observed) =>
            emit({ type: 'settlement.status', depositAddress: recipient, status: observed }),
        })

        // An unrelated hash neither settles the deposit nor is consumed: the
        // payer can still present the observed transaction.
        if (!OneClick.matchesOriginTx(status, hash, originNetwork))
          throw new Errors.VerificationFailedError({
            reason:
              'the presented transaction hash is not among the deposits observed for this address',
          })

        // 1Click also reports SUCCESS for a deposit it neither swapped nor
        // refunded. Only the exact no-payout signature is final; any other
        // evidence-less SUCCESS may still be filling in, so nothing is settled.
        const reference = OneClick.settlementReference(status)
        const swapped = status.status === 'SUCCESS' && !!reference && OneClick.swapped(status)
        if (status.status === 'SUCCESS' && !swapped && !OneClick.noPayout(status))
          throw new OneClick.OneClickUnavailableError(
            '1Click reported SUCCESS before its swap details',
          )

        // 1Click still accepts a top-up before the deposit deadline: the
        // deposit stays presentable and the hash is not consumed.
        if (status.status === 'INCOMPLETE_DEPOSIT') {
          emit({
            type: 'settlement.suspended',
            depositAddress: recipient,
            originTxHash: hash,
            reason: 'incomplete',
          })
          throw OneClick.terminalError(status) ?? new Errors.PaymentInsufficientError()
        }

        // Settlement is the atomic transition: of all credentials for this
        // deposit address, only the one that records it gets the outcome.
        // The markers live as long as the deposit can be redeemed.
        const markerUntil = redeemUntil(methodDetails) + settlementTimeoutMs + 60_000
        if (!(await Store.tryClaim(store, settledKey(recipient), markerUntil)))
          throw new Errors.CredentialReplayedError({
            reason: 'this deposit address is already settled',
          })
        // Reported by the request that settles the deposit, and only by it.
        emit({
          type: 'settlement.terminal',
          depositAddress: recipient,
          originTxHash: hash,
          status: status.status,
          swapped,
          ...(reference !== undefined && { destinationTxHash: reference }),
        })
        try {
          await Store.tryClaim(store, hashKey(hash), markerUntil)
        } catch {
          // Bookkeeping must not mask the outcome: the settled marker above
          // already prevents a second receipt for this deposit.
        }

        if (status.status !== 'SUCCESS')
          throw (
            OneClick.terminalError(status) ??
            new SettlementFailedError({ reason: `unexpected terminal status ${status.status}` })
          )
        if (!reference || !swapped) {
          const deposited = status.swapDetails?.depositedAmount
          throw new Errors.PaymentInsufficientError({
            reason: `the deposit${deposited ? ` of ${deposited}` : ''} at ${recipient} was not swapped and was not refunded automatically; do not send more funds to this address`,
          })
        }

        emit({
          type: 'receipt.issued',
          challengeId: challenge.id,
          depositAddress: recipient,
          originTxHash: hash,
          reference,
        })
        return Types.toReceipt({
          challengeId: challenge.id,
          reference,
          originTxHash: hash,
          destinationNetwork: methodDetails.destinationNetwork,
          ...(externalId !== undefined && { externalId }),
        })
      } catch (error) {
        // Backend unavailability / settlement timeout: 5xx, never
        // verification-failed; nothing is settled, so the same credential
        // can be presented again.
        if (error instanceof OneClick.OneClickUnavailableError) {
          emit({
            type: 'settlement.suspended',
            depositAddress: recipient,
            originTxHash: hash,
            reason: 'unavailable',
          })
          throw new SettlementUnavailableError({
            reason: `${error.message}; present the same credential again later`,
            retryAfter,
          })
        }
        if (error instanceof OneClick.PollTimeoutError) {
          emit({
            type: 'settlement.suspended',
            depositAddress: recipient,
            originTxHash: hash,
            reason: 'timeout',
          })
          throw new SettlementTimeoutError({ retryAfter, timeoutMs: settlementTimeoutMs })
        }
        throw error
      } finally {
        // Owner-checked; a failed release must not mask the outcome (the lease expires).
        await Store.releaseClaim(store, claimKey(recipient), owner).catch(() => undefined)
      }
    },
  })
}

function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0)
    throw new Error(`nearintents-mpp-sdk: ${name} must be a positive finite number.`)
}

function assertNonNegativeFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0)
    throw new Error(`nearintents-mpp-sdk: ${name} must be a non-negative finite number.`)
}

export declare namespace charge {
  /**
   * Structured settlement-progress events for merchant observability (wire
   * them to your logger via `charge({ onEvent })`). All referenced values —
   * deposit addresses and tx hashes — are public on-chain data. Outcome-level
   * events (`payment.success` / `payment.failed` / `challenge.created`) come
   * from mppx itself via `mppx.on(...)`.
   */
  type Event =
    | {
        type: 'quote.minted'
        depositAddress: string
        amountIn: string
        minAmountIn: string
        amountOut: string
        /** Deposit deadline 1Click enforces (challenge `expires` + `quoteDeadlineBuffer`). */
        deadline: string
        timeEstimate: number
        /** 1Click asset ids the configured CAIP-19 assets resolved to. */
        originAssetId: string
        destinationAssetId: string
      }
    | { type: 'deposit.submitted'; depositAddress: string; originTxHash: string; accepted: boolean }
    | { type: 'settlement.status'; depositAddress: string; status: OneClick.SwapStatus }
    | {
        type: 'settlement.terminal'
        depositAddress: string
        originTxHash: string
        status: OneClick.SwapStatus
        /**
         * Whether the merchant was paid. `false` on a `SUCCESS` means 1Click
         * kept the deposit without swapping it; no receipt is issued.
         */
        swapped: boolean
        /** Destination-chain transaction hash, or an intent hash when 1Click reports none. */
        destinationTxHash?: string | undefined
      }
    | {
        type: 'settlement.suspended'
        depositAddress: string
        originTxHash: string
        /**
         * The credential was NOT consumed; the client presents it again later
         * (`incomplete`: after topping up the deposit).
         */
        reason: 'unavailable' | 'timeout' | 'incomplete'
      }
    | {
        type: 'credential.refused'
        challengeId: string
        /**
         * Why the echoed challenge is not redeemable here. `signature`, `realm`
         * or `terms` on every payment means `charge()` is configured
         * differently from `Mppx.create()` or from the route that issued it.
         */
        reason: Refusal
      }
    | {
        type: 'receipt.issued'
        challengeId: string
        depositAddress: string
        originTxHash: string
        reference: string
      }

  type Refusal = 'method' | 'signature' | 'realm' | 'terms' | 'deadline' | 'settled'

  type Defaults = Types.ChargeRequest

  type Parameters = {
    /** Source asset the client pays with, as CAIP-19. Its chain is the origin network. */
    originAsset: string
    /** Destination asset the merchant receives, as CAIP-19. Its chain is the destination network. */
    destinationAsset: string
    /** Merchant address on the destination chain. */
    destinationRecipient: string
    /**
     * Origin-chain refund address, either fixed or resolved before each wet
     * quote. Prefer a resolver backed by authenticated payer context (or a
     * validated HTTP header) so failed swaps return funds directly to the
     * payer. A resolved address is quote-bound and echoed in the challenge.
     */
    refundTo:
      | string
      | ((parameters: {
          /** Captured transport request. HTTP integrations can read a payer hint from headers. */
          capturedRequest?: Method.CapturedRequest | undefined
          /** CAIP-2 origin network whose address format the resolver must return. */
          originNetwork: string
        }) => string | Promise<string>)
    /**
     * Price: exact amount the merchant receives, in base units of
     * `destinationAsset` (EXACT_OUTPUT). One `charge()` per price.
     */
    amountOut: string
    /** Slippage tolerance in basis points, applied to the input side. @default 100 */
    slippageTolerance?: number | undefined
    /**
     * 1Click referral identifier (distribution-channel attribution / fee
     * tracking) attached to every quote this method mints. @default "mpp"
     */
    referral?: string | undefined
    /**
     * Settlement-progress observer ({@link charge.Event}) — the library never
     * logs on its own; wire this to your logger. Handler errors are swallowed
     * and never affect payment processing.
     */
    onEvent?: ((event: Event) => void) | undefined
    /** Human-readable payment description for challenges. */
    description?: string | undefined
    /** Merchant reference echoed into challenges and receipts. */
    externalId?: string | undefined
    /** 1Click API configuration (base URL, JWT, fetch, network tables). */
    oneClick?: OneClick.Config | undefined
    /**
     * The secret key (or keys, while rotating) `Mppx.create()` uses. The
     * method authenticates an echoed challenge with it before treating its
     * deposit address as redeemable; with a different key every credential is
     * refused after the payer has paid. @default process.env.MPP_SECRET_KEY
     */
    secretKey?: string | readonly string[] | undefined
    /**
     * The `realm` passed to `Mppx.create()`, if one is. A challenge issued
     * under another realm is refused. @default as mppx: `MPP_REALM` (or the
     * platform's hostname variable), else the request hostname
     */
    realm?: string | undefined
    /**
     * Atomic store for replay protection (in-flight claims, settled deposit
     * addresses, consumed hashes). Must be durable and shared by every
     * instance that serves the route (e.g. redis): on a lost or separate
     * store a served credential can be delivered again. `Store.memory()` is
     * for tests and single-process development only.
     */
    store: Store.AtomicStore
    /**
     * Seconds between the challenge `expires` (set on the mppx route) and the
     * deposit deadline requested from 1Click, so a deposit sent just before
     * `expires` still arrives in time. @default 900
     */
    quoteDeadlineBuffer?: number | undefined
    /**
     * Seconds verify() holds the request while polling for a terminal status
     * before it answers 504. Keep it below any proxy timeout in front of the
     * server (the default fits under the common 30 s limit): a response that
     * a proxy cuts off after the deposit settled is lost, and the credential
     * is then refused. @default 25
     */
    settlementTimeout?: number | undefined
    /** Status poll interval in milliseconds. @default 2000 */
    pollInterval?: number | undefined
  }
}
