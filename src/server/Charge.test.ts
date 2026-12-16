import { Challenge, Credential, Receipt, Store } from 'mppx'
import { Budget, Mppx as ClientMppx } from 'mppx/client'
import { Mppx } from 'mppx/server'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createOneClickMock, type OneClickMock } from '../../test/OneClickMock.js'
import { charge as clientCharge, resume } from '../client/Charge.js'
import type { SwapDetails } from '../internal/OneClick.js'
import * as Methods from '../Methods.js'
import type * as Types from '../Types.js'
import { charge } from './Charge.js'

const URL_ = 'https://api.example.com/resource'
const SECRET = 'e2e-secret-key-of-at-least-32-bytes!'
const ARB_USDC = 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831'
const NEAR_USDC =
  'near:mainnet/nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1'
const HASH = '0x9bcff372aee89b648c922b850573b22387c31d693079f5e37cd255814e2d615a'
const OTHER_HASH = '0x1111111111111111111111111111111111111111111111111111111111111111'
/** The mock's first deposit address for an eip155 origin. */
const DEPOSIT_1 = '0x0000000000000000000000000000000000000001'
const HOUR = 3_600_000

const problem = (name: string) => `https://paymentauth.org/problems/${name}`
const hashMarker = (hash: string) => `nearintents-mpp-sdk:hash:eip155:42161:${hash.slice(2)}`
const settledMarker = (address: string) => `nearintents-mpp-sdk:settled:eip155:42161:${address}`

let mock: OneClickMock

afterEach(() => {
  mock?.close()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

/** A server on the current mock. Several of them model restarts, replicas and other deployments. */
function server(
  { oneClick, ...overrides }: Partial<charge.Parameters> = {},
  mppxOptions: { realm?: string } = {},
) {
  const store = overrides.store ?? Store.memory()
  const method = charge({
    originAsset: ARB_USDC,
    destinationAsset: NEAR_USDC,
    destinationRecipient: 'merchant.near',
    refundTo: '0x2527D02599Ba641c19FEa793cD0F9a6e8457C317',
    amountOut: '1000000',
    oneClick: { baseUrl: mock.url, ...oneClick },
    secretKey: SECRET,
    store,
    settlementTimeout: 5,
    pollInterval: 5,
    ...overrides,
  })
  const mppx = Mppx.create({ secretKey: SECRET, ...mppxOptions, methods: [method] })
  return { handler: mppx.charge({}), mppx, store }
}

async function setup(overrides: Partial<charge.Parameters> = {}) {
  mock = await createOneClickMock()
  return server(overrides)
}

type Handler = ReturnType<typeof server>['handler']
type Issued = Awaited<ReturnType<typeof get402>>

async function get402(handler: Handler, init?: RequestInit) {
  const result = await handler(new Request(URL_, init))
  expect(result.status).toBe(402)
  if (result.status !== 402) throw new Error('unreachable')
  return Challenge.fromResponse(result.challenge)
}

const requestOf = (challenge: { request: unknown }) => challenge.request as Types.ChargeRequest
const recipientOf = (challenge: { request: unknown }) => requestOf(challenge).recipient
const quotesMinted = () => mock.requests.filter((r) => r.path === '/v0/quote').length
const statusCalls = () => mock.requests.filter((r) => r.path === '/v0/status').length

/** Presents `hash` for `challenge` without any deposit reaching 1Click. */
function present(handler: Handler, challenge: Challenge.Challenge, hash: string) {
  const authorization = Credential.serialize(
    Credential.from({ challenge, payload: { type: 'hash', hash } }),
  )
  return handler(new Request(URL_, { headers: { authorization } }))
}

/** The honest path: the deposit lands on the origin chain, then the client presents its hash. */
async function pay(handler: Handler, challenge: Issued, hash: string) {
  mock.deposit(recipientOf(challenge), hash)
  const authorization = await clientCharge().createCredential({
    challenge,
    context: { hash },
  } as never)
  return handler(new Request(URL_, { headers: { authorization } }))
}

/** A challenge over `challenge`'s terms, signed with `secretKey` (the server's by default). */
function signed(challenge: Issued, secretKey = SECRET) {
  return Challenge.fromMethod(Methods.charge, {
    realm: challenge.realm,
    request: requestOf(challenge),
    secretKey,
    expires: challenge.expires!,
  }) as Challenge.Challenge
}

async function problemOf(result: Awaited<ReturnType<Handler>>) {
  expect(result.status).toBe(402)
  if (result.status !== 402) throw new Error('unreachable')
  const body = (await result.challenge.clone().json()) as {
    type: string
    status: number
    detail?: string
  }
  return { body, response: result.challenge }
}

/** The answer to a refused credential: invalid-challenge, carrying only the unpayable placeholder. */
async function expectRefused(result: Awaited<ReturnType<Handler>>) {
  const { body, response } = await problemOf(result)
  expect(body.type).toBe(problem('invalid-challenge'))
  const offered = Challenge.fromResponse(response)
  expect(recipientOf(offered)).toBe('unavailable')
  expect(requestOf(offered).amount).toBe('0')
  return offered
}

/** Moves the clock without touching timers: mppx, the method and the mock all read Date. */
function travel(to: number) {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(to)
}

describe('402 → deposit → credential → 200 + receipt (success path)', () => {
  test('full flow with a spec-conformant challenge and extended receipt', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)

    // Challenge surface (spec §Request Schema): unique deposit address as
    // recipient, EXACT_OUTPUT legs, expires present.
    const request = requestOf(challenge)
    expect(challenge.method).toBe('nearintents')
    expect(challenge.intent).toBe('charge')
    expect(challenge.expires).toBeDefined()
    expect(request.recipient).toBe(DEPOSIT_1)
    expect(request.currency).toBe(ARB_USDC)
    expect(request.amount).toBe('1010000') // minAmountIn + 100 bps slippage buffer
    expect(request.methodDetails).toMatchObject({
      originNetwork: 'eip155:42161',
      destinationNetwork: 'near:mainnet',
      destinationAsset: NEAR_USDC,
      destinationRecipient: 'merchant.near',
      amountOut: '1000000',
      minAmountIn: '1000000',
      depositMemo: null,
      settlementBackend: 'near-intents',
      credentialTypes: ['hash'],
      refundTo: '0x2527D02599Ba641c19FEa793cD0F9a6e8457C317',
    })

    const result = await pay(handler, challenge, HASH)
    expect(result.status).toBe(200)
    if (result.status !== 200) throw new Error('unreachable')

    const response = result.withReceipt(Response.json({ data: 'paid' }))
    const receipt = Receipt.fromResponse(response) as Types.NearIntentsReceipt
    expect(receipt.method).toBe('nearintents')
    expect(receipt.status).toBe('success')
    expect(receipt.challengeId).toBe(challenge.id)
    expect(receipt.originTxHash).toBe(HASH)
    expect(receipt.reference).toBe(`mock-dest-${DEPOSIT_1}`)
    expect(receipt.destinationNetwork).toBe('near:mainnet')

    // The deposit notification accelerator was sent.
    expect(mock.requests.some((r) => r.path === '/v0/deposit/submit')).toBe(true)
  })

  test('no sharing: every credential-less 402 mints its own quote and deposit address, and stores nothing', async () => {
    const { handler, store } = await setup()
    const touched: string[] = []
    for (const op of ['get', 'put', 'update', 'tryClaim'] as const) {
      const original = store[op]!.bind(store) as (...args: unknown[]) => unknown
      ;(store as unknown as Record<string, unknown>)[op] = (...args: unknown[]) => {
        touched.push(String(args[0]))
        return original(...args)
      }
    }
    const first = await get402(handler)
    const second = await get402(handler)
    expect(recipientOf(second)).not.toBe(recipientOf(first))
    expect(quotesMinted()).toBe(2)
    expect(touched).toEqual([]) // no store access at all when a challenge is issued
  })

  test('the deposit deadline is the challenge expires plus quoteDeadlineBuffer: requested from 1Click and signed into the request', async () => {
    const events: charge.Event[] = []
    // The mock, like live 1Click, answers with a deadline days later; the method must not act on it.
    const { handler } = await setup({ quoteDeadlineBuffer: 600, onEvent: (e) => events.push(e) })
    const challenge = await get402(handler)

    const deadline = new Date(Date.parse(challenge.expires!) + 600_000).toISOString()
    const sent = mock.requests.find((r) => r.path === '/v0/quote')!.body as { deadline: string }
    expect(sent.deadline).toBe(deadline)
    expect(requestOf(challenge).methodDetails.depositDeadline).toBe(deadline)
    expect(events[0]).toMatchObject({
      type: 'quote.minted',
      deadline,
      originAssetId: 'nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near',
      destinationAssetId: 'nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1',
    })
  })

  test('a response deadline earlier than the requested one becomes the deposit deadline', async () => {
    const { handler } = await setup()
    const earlier = new Date(Date.now() + 10 * 60_000).toISOString() // after expires, before +15 min
    mock.script({ deadline: earlier })
    expect(requestOf(await get402(handler)).methodDetails.depositDeadline).toBe(earlier)
  })

  test('a quote whose deadline cannot cover the challenge expires fails loud', async () => {
    const { handler } = await setup()
    mock.script({ deadline: new Date(Date.now() + 60_000).toISOString() })
    await expect(handler(new Request(URL_))).rejects.toThrow(/before the challenge expires/)
  })

  test('a token list entry marked (DEPRECATED) never supplies the asset id', async () => {
    mock = await createOneClickMock()
    const live = mock.tokens.find((token) => token.blockchain === 'arb')!
    mock.tokens.unshift({ ...live, assetId: 'nep141:old-usdc.near', symbol: 'USDC (DEPRECATED)' })
    await get402(server().handler)
    const sent = mock.requests.find((r) => r.path === '/v0/quote')!.body as { originAsset: string }
    expect(sent.originAsset).toBe(live.assetId)
  })

  test('every minted quote carries the "mpp" distribution-channel referral by default', async () => {
    const { handler } = await setup()
    await get402(handler)
    const quoteRequest = mock.requests.find((r) => r.path === '/v0/quote')
    expect((quoteRequest!.body as { referral?: string }).referral).toBe('mpp')
  })

  test('the referral is overridable per method instance', async () => {
    const { handler } = await setup({ referral: 'custom-partner' })
    await get402(handler)
    const quoteRequest = mock.requests.find((r) => r.path === '/v0/quote')
    expect((quoteRequest!.body as { referral?: string }).referral).toBe('custom-partner')
  })

  test('onEvent reports the settlement lifecycle in order (and survives a throwing handler)', async () => {
    const events: charge.Event[] = []
    const { handler } = await setup({
      onEvent: (event) => {
        events.push(event)
        throw new Error('observer bug — must not affect settlement')
      },
    })
    const challenge = await get402(handler)
    expect((await pay(handler, challenge, HASH)).status).toBe(200)

    const types = events.map((event) => event.type)
    expect(types[0]).toBe('quote.minted')
    expect(types).toContain('deposit.submitted')
    expect(types).toContain('settlement.status')
    expect(types.indexOf('settlement.terminal')).toBeGreaterThan(types.indexOf('deposit.submitted'))
    expect(types.at(-1)).toBe('receipt.issued')

    const terminal = events.find((event) => event.type === 'settlement.terminal')
    expect(terminal).toMatchObject({ status: 'SUCCESS', swapped: true, originTxHash: HASH })
    const issued = events.find((event) => event.type === 'receipt.issued')
    expect(issued).toMatchObject({ challengeId: challenge.id, originTxHash: HASH })
  })

  test('onEvent reports settlement.suspended on timeout (credential not consumed)', async () => {
    const events: charge.Event[] = []
    const { handler } = await setup({
      settlementTimeout: 0.1,
      pollInterval: 10,
      onEvent: (event) => events.push(event),
    })
    mock.script({ statuses: ['PROCESSING'] })
    const challenge = await get402(handler)
    expect((await pay(handler, challenge, HASH)).status).toBe(402)

    expect(events.find((event) => event.type === 'settlement.suspended')).toMatchObject({
      reason: 'timeout',
      originTxHash: HASH,
    })
    expect(events.some((event) => event.type === 'settlement.terminal')).toBe(false)
  })

  test('per-request refund resolver binds each quote to the payer refund address', async () => {
    const { handler } = await setup({
      refundTo: ({ capturedRequest }) =>
        capturedRequest?.headers.get('near-intents-refund-to') ?? '',
    })

    const payerA = '0x1111111111111111111111111111111111111111'
    const payerB = '0x2222222222222222222222222222222222222222'
    const first = await get402(handler, { headers: { 'near-intents-refund-to': payerA } })
    const second = await get402(handler, { headers: { 'near-intents-refund-to': payerB } })

    expect(requestOf(first).methodDetails.refundTo).toBe(payerA)
    expect(requestOf(second).methodDetails.refundTo).toBe(payerB)
    const quoteRequests = mock.requests
      .filter((request) => request.path === '/v0/quote')
      .map((request) => (request.body as { refundTo: string }).refundTo)
    expect(quoteRequests).toEqual([payerA, payerB])

    // Redemption rests on the signed challenge, not on running the resolver again.
    expect((await pay(handler, first, HASH)).status).toBe(200)
  })

  test('a price set on the route is refused, not silently ignored', async () => {
    const { handler, mppx } = await setup()
    const { depositDeadline: _, ...methodDetails } = requestOf(await get402(handler)).methodDetails
    const priced = mppx.charge({
      methodDetails: { ...methodDetails, amountOut: '2000000' },
    } as never)
    await expect(priced(new Request(URL_))).rejects.toThrow(/one charge\(\) per price/)
    expect(quotesMinted()).toBe(1)
  })

  test('per-request refund resolver fails closed when payer context is missing', async () => {
    const { handler } = await setup({ refundTo: () => '' })
    await expect(handler(new Request(URL_))).rejects.toThrow(/must know the payer refund address/)
  })

  test.each([
    ['the token list', 0],
    ['a quote', 1],
  ])('a 429 from 1Click while fetching %s answers 503, not an unhandled error', async (_, warm) => {
    const { handler } = await setup()
    for (let n = 0; n < warm; n++) await get402(handler) // the token list is cached after the first
    mock.failNextRequests(1, 429)

    const result = await handler(new Request(URL_))
    expect(result.status).toBe(402) // wrapper status; the HTTP response carries 503
    if (result.status !== 402) throw new Error('unreachable')
    expect(result.challenge.status).toBe(503)
    expect(result.challenge.headers.get('retry-after')).toBe('5')
    const { detail } = (await result.challenge.clone().json()) as { detail: string }
    expect(detail).toContain('request the resource again later')
    // No quote, so nothing payable is advertised.
    expect(recipientOf(Challenge.fromHeaders(result.challenge.headers))).toBe('unavailable')

    expect(recipientOf(await get402(handler))).toMatch(/^0x/)
  })
})

describe('production configuration guardrails', () => {
  const create = (overrides: Partial<charge.Parameters>) =>
    charge({
      originAsset: ARB_USDC,
      destinationAsset: NEAR_USDC,
      destinationRecipient: 'merchant.near',
      refundTo: '0x2527D02599Ba641c19FEa793cD0F9a6e8457C317',
      amountOut: '1000000',
      secretKey: SECRET,
      store: Store.memory(),
      ...overrides,
    })

  test('fails fast when the replay store is missing or not atomic', () => {
    const nonAtomicStore = {
      async get() {
        return null
      },
      async put() {},
      async delete() {},
    }
    expect(() => create({ store: nonAtomicStore as never })).toThrow(/atomic store/)
    expect(() => create({ store: undefined as never })).toThrow(/atomic store/)
    // A custom tryClaim without an owner-aware release would fail only after a payer has paid.
    const { releaseClaim: _, ...noRelease } = Store.memory()
    expect(() => create({ store: noRelease as never })).toThrow(/atomic store/)
  })

  test('needs the secret key: from the parameter, or from MPP_SECRET_KEY as mppx itself', () => {
    vi.stubEnv('MPP_SECRET_KEY', '')
    expect(() => create({ secretKey: undefined })).toThrow(/MPP_SECRET_KEY/)
    expect(() => create({ secretKey: '' })).toThrow(/MPP_SECRET_KEY/)
    expect(() => create({ secretKey: [] })).toThrow(/MPP_SECRET_KEY/)
    vi.stubEnv('MPP_SECRET_KEY', SECRET)
    expect(() => create({ secretKey: undefined })).not.toThrow()
  })

  test('fails fast on unsafe price, timeout, polling, and slippage values', () => {
    for (const amountOut of ['0', '00', '', '1.5', '-1', undefined])
      expect(() => create({ amountOut: amountOut as never })).toThrow(/amountOut/)
    expect(() => create({ settlementTimeout: 0 })).toThrow(/settlementTimeout/)
    expect(() => create({ pollInterval: -1 })).toThrow(/pollInterval/)
    expect(() => create({ oneClick: { requestTimeoutMs: 0 } })).toThrow(
      /oneClick\.requestTimeoutMs/,
    )
    expect(() => create({ slippageTolerance: 10_001 })).toThrow(/slippageTolerance/)
  })
})

describe('non-success terminals → 402 with mapped problem type + fresh-challenge recovery', () => {
  test.each(['REFUNDED', 'FAILED'] as const)('%s maps to settlement-failed', async (outcome) => {
    const events: charge.Event[] = []
    const { handler } = await setup({ onEvent: (event) => events.push(event) })
    mock.script({ outcome })
    const challenge = await get402(handler)

    const { body } = await problemOf(await pay(handler, challenge, HASH))
    expect(body.type).toBe(problem('settlement-failed'))
    expect(events.find((event) => event.type === 'settlement.terminal')).toMatchObject({
      status: outcome,
      swapped: false,
    })

    // Recovery: the next request mints a fresh quote (new deposit address)…
    const fresh = await get402(handler)
    expect(recipientOf(fresh)).not.toBe(recipientOf(challenge))
    // …and the spent hash is permanently consumed, even against the fresh challenge.
    const { body: replayBody } = await problemOf(await present(handler, fresh, HASH))
    expect(replayBody.type).toBe(problem('invalid-challenge'))
    expect(replayBody.detail).toContain('already been used')
  })
})

describe('INCOMPLETE_DEPOSIT is not final (1Click accepts a top-up until the deposit deadline)', () => {
  test('payment-insufficient without settling the deposit or consuming the hash; the top-up redeems', async () => {
    const events: charge.Event[] = []
    const { handler, store } = await setup({ onEvent: (event) => events.push(event) })
    mock.script({ outcome: 'INCOMPLETE_DEPOSIT' })
    const challenge = await get402(handler)

    const { body } = await problemOf(await pay(handler, challenge, HASH))
    expect(body.type).toBe(problem('payment-insufficient'))
    expect(await store.get(settledMarker(DEPOSIT_1))).toBeNull()
    expect(await store.get(hashMarker(HASH))).toBeNull()
    // Reported as a suspension: the outcome is not final yet.
    expect(events.some((event) => event.type === 'settlement.terminal')).toBe(false)
    expect(events.find((event) => event.type === 'settlement.suspended')).toMatchObject({
      reason: 'incomplete',
    })

    // The payer tops up the same address; 1Click completes the swap.
    mock.setStatuses(DEPOSIT_1, ['PROCESSING', 'SUCCESS'])
    expect((await pay(handler, challenge, HASH)).status).toBe(200)
    expect(quotesMinted()).toBe(1)
  })
})

describe('SUCCESS is not proof of payment (1Click reports it for a deposit it never swapped)', () => {
  test('a SUCCESS with the no-payout signature answers payment-insufficient and spends the deposit', async () => {
    const events: charge.Event[] = []
    const { handler, store } = await setup({ onEvent: (event) => events.push(event) })
    mock.script({ noSwap: true })
    const challenge = await get402(handler)

    const { body } = await problemOf(await pay(handler, challenge, HASH))
    expect(body.type).toBe(problem('payment-insufficient'))
    expect(body.detail).toContain('deposit of 10')
    expect(body.detail).toContain('was not swapped')
    expect(body.detail).toContain('was not refunded automatically')
    expect(body.detail).toContain('do not send more funds to this address')
    // The merchant can see it: a SUCCESS that paid nothing, and no receipt.
    expect(events.find((event) => event.type === 'settlement.terminal')).toMatchObject({
      status: 'SUCCESS',
      swapped: false,
    })
    expect(events.some((event) => event.type === 'receipt.issued')).toBe(false)

    // Final: the deposit address is settled and the hash consumed.
    expect(await store.get(settledMarker(DEPOSIT_1))).not.toBeNull()
    expect(await store.get(hashMarker(HASH))).not.toBeNull()
    await expectRefused(await pay(handler, challenge, HASH))
  })

  test.each<[string, SwapDetails]>([
    ['an output amount but no intent hash', { intentHashes: [] }],
    ['an intent hash but no output amount', { amountOut: null, destinationChainTxHashes: [] }],
    ['an empty intent hash', { intentHashes: [''] }],
    ['a destination hash only', { amountOut: null, intentHashes: [] }],
    ['an output amount only', { intentHashes: [], destinationChainTxHashes: [] }],
  ])(
    'a SUCCESS with %s is retried, not refused: 503, then the same credential gets 200',
    async (_, swapDetails) => {
      const events: charge.Event[] = []
      const { handler, store } = await setup({ onEvent: (event) => events.push(event) })
      mock.script({ statuses: [{ status: 'SUCCESS', swapDetails }, 'SUCCESS'] })
      const challenge = await get402(handler)
      mock.deposit(DEPOSIT_1, HASH)

      const first = await present(handler, challenge, HASH)
      expect(first.status).toBe(402)
      if (first.status !== 402) throw new Error('unreachable')
      expect(first.challenge.status).toBe(503)
      expect(first.challenge.headers.get('retry-after')).toBe('6')
      const { detail } = (await first.challenge.json()) as { detail: string }
      expect(detail).toContain('present the same credential again')
      // Nothing is settled or consumed, and the merchant sees a suspension, not a terminal success.
      expect(await store.get(settledMarker(DEPOSIT_1))).toBeNull()
      expect(await store.get(hashMarker(HASH))).toBeNull()
      expect(events.some((event) => event.type === 'settlement.terminal')).toBe(false)
      expect(events.find((event) => event.type === 'settlement.suspended')).toMatchObject({
        reason: 'unavailable',
      })

      expect((await present(handler, challenge, HASH)).status).toBe(200)
    },
  )

  // Deviation from draft-01 (README): the reference may be the NEAR intent hash.
  test.each<[string, SwapDetails]>([
    ['no destination hash', { destinationChainTxHashes: [], nearTxHashes: ['mock-near-hash'] }],
    ['an empty destination hash', { destinationChainTxHashes: [{ hash: '' }] }],
  ])('a SUCCESS with %s answers 200 with the intent hash as reference', async (_, swapDetails) => {
    const { handler } = await setup()
    mock.script({ swapDetails })
    const challenge = await get402(handler)

    const result = await pay(handler, challenge, HASH)
    expect(result.status).toBe(200)
    if (result.status !== 200) throw new Error('unreachable')
    const receipt = Receipt.fromResponse(result.withReceipt(Response.json({})))
    expect(receipt.reference).toBe(`mock-intent-${DEPOSIT_1}`)
  })
})

describe('replay protection', () => {
  test('a settled credential cannot be replayed', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    expect((await pay(handler, challenge, HASH)).status).toBe(200)
    await expectRefused(await present(handler, challenge, HASH))
  })

  test('a consumed hash is rejected against a brand-new challenge', async () => {
    const { handler } = await setup()
    expect((await pay(handler, await get402(handler), HASH)).status).toBe(200)

    // 1Click would list it for the new address too; it is refused before any 1Click call.
    const fresh = await get402(handler)
    const calls = statusCalls()
    const { body } = await problemOf(await pay(handler, fresh, HASH))
    expect(body.type).toBe(problem('invalid-challenge'))
    expect(body.detail).toContain('already been used')
    expect(statusCalls()).toBe(calls)
  })

  test('hex replay keys ignore case and the optional 0x prefix', async () => {
    const { handler } = await setup()
    expect((await pay(handler, await get402(handler), HASH)).status).toBe(200)

    const equivalent = HASH.slice(2).toUpperCase()
    const { body } = await problemOf(await pay(handler, await get402(handler), equivalent))
    expect(body.type).toBe(problem('invalid-challenge'))
  })

  test('case-sensitive NEAR hashes do not collide in the replay store', async () => {
    const { handler } = await setup({
      originAsset: NEAR_USDC,
      destinationAsset: ARB_USDC,
      destinationRecipient: '0x2527D02599Ba641c19FEa793cD0F9a6e8457C317',
      refundTo: 'merchant.near',
    })
    expect((await pay(handler, await get402(handler), 'AbCDefghijk123456789')).status).toBe(200)
    expect((await pay(handler, await get402(handler), 'aBCDefghijk123456789')).status).toBe(200)
  })

  test('concurrency: the same credential presented twice settles exactly once', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    mock.deposit(DEPOSIT_1, HASH)

    const [a, b] = await Promise.all([
      present(handler, challenge, HASH),
      present(handler, challenge, HASH),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 402])
  })

  test('a deposit address that is being settled answers 504 (present again); a lapsed lease is reclaimable', async () => {
    const { handler, store } = await setup()
    const challenge = await get402(handler)
    const key = `nearintents-mpp-sdk:claim:eip155:42161:${DEPOSIT_1}`
    // A crashed settlement left its claim behind; while the lease is live the deposit is busy…
    expect(await Store.tryClaim(store, key, Date.now() + 150, 'crashed-request')).toBe(true)
    const busy = await pay(handler, challenge, HASH)
    expect(busy.status).toBe(402)
    if (busy.status !== 402) throw new Error('unreachable')
    expect(busy.challenge.status).toBe(504)
    expect(busy.challenge.headers.get('retry-after')).toBe('6')
    expect(statusCalls()).toBe(0)
    // …and once it lapses the same credential settles.
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect((await pay(handler, challenge, HASH)).status).toBe(200)
  })
})

describe('a settled deposit → invalid-challenge → fresh quote on the next request (client recovery)', () => {
  test('a credential for a settled deposit is refused without re-advertising the address or minting', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    expect((await pay(handler, challenge, HASH)).status).toBe(200)

    // Another transaction at the same address cannot redeem it a second time.
    // The 402 carries the unpayable placeholder, not the spent address, and no quote was minted for it.
    await expectRefused(await pay(handler, challenge, '0xabcdef0123456789abcdef'))
    expect(quotesMinted()).toBe(1)

    // Spec §Client Recovery: re-request without the credential for a fresh quote.
    const fresh = await get402(handler)
    expect(recipientOf(fresh)).not.toBe(recipientOf(challenge))
    expect((await pay(handler, fresh, '0x1111111111111111111111')).status).toBe(200)
  })
})

describe('backend unavailability and settlement timeout (5xx, never verification-failed)', () => {
  test('1Click down during settlement → 503; the same credential succeeds after recovery', async () => {
    const { handler } = await setup({ settlementTimeout: 0.2, pollInterval: 20 })
    const challenge = await get402(handler)
    mock.deposit(DEPOSIT_1, HASH)

    mock.failNextRequests(1000)
    const down = await present(handler, challenge, HASH)
    expect(down.status).toBe(402) // wrapper status; the HTTP response carries 503
    if (down.status !== 402) throw new Error('unreachable')
    expect(down.challenge.status).toBe(503)

    mock.failNextRequests(0)
    expect((await present(handler, challenge, HASH)).status).toBe(200)
  })

  test('a 429 and an unparseable 200 from the status endpoint are retried until SUCCESS', async () => {
    const injected = [
      new Response('rate limited', { status: 429 }),
      new Response('<html>maintenance</html>', { headers: { 'content-type': 'text/html' } }),
    ]
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname
      const response = path === '/v0/status' ? injected.shift() : undefined
      return response ?? globalThis.fetch(input, init)
    }
    const { handler } = await setup({ oneClick: { fetch } })
    const challenge = await get402(handler)

    expect((await pay(handler, challenge, HASH)).status).toBe(200)
    expect(injected).toHaveLength(0)
  })

  test('swap still in flight past the budget → 504; the same credential succeeds later', async () => {
    const { handler } = await setup({ settlementTimeout: 0.1, pollInterval: 10 })
    mock.script({ statuses: ['PROCESSING'] })
    const challenge = await get402(handler)

    const pending = await pay(handler, challenge, HASH)
    expect(pending.status).toBe(402)
    if (pending.status !== 402) throw new Error('unreachable')
    expect(pending.challenge.status).toBe(504)
    expect(pending.challenge.headers.get('retry-after')).toBe('6') // a 120 s estimate

    mock.setStatuses(DEPOSIT_1, ['SUCCESS'])
    expect((await present(handler, challenge, HASH)).status).toBe(200)
  })

  test('Retry-After grows with the time estimate, up to a minute: a slow origin is polled less often', async () => {
    const { handler } = await setup({ settlementTimeout: 0.1, pollInterval: 10 })
    mock.script({ timeEstimate: 1800, statuses: ['PROCESSING'] })
    const pending = await pay(handler, await get402(handler), HASH)
    expect(pending.status).toBe(402)
    if (pending.status !== 402) throw new Error('unreachable')
    expect(pending.challenge.status).toBe(504)
    expect(pending.challenge.headers.get('retry-after')).toBe('60')
  })

  test('the default hold is 25 seconds, below the common 30-second proxy limit', async () => {
    const { handler } = await setup({ settlementTimeout: undefined, pollInterval: 10 })
    mock.script({ statuses: ['PROCESSING'] })
    const challenge = await get402(handler)
    mock.deposit(DEPOSIT_1, HASH)

    // The poll loop measures its budget on the clock; only the clock moves here.
    const start = Date.now()
    travel(start)
    const pending = present(handler, challenge, HASH)
    const answered = (withinMs: number) =>
      Promise.race([
        pending.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), withinMs)),
      ])
    expect(await answered(100)).toBe(false) // polling has started
    travel(start + 24_000)
    expect(await answered(100)).toBe(false)
    travel(start + 25_100)
    const { body } = await problemOf(await pending)
    expect(body.detail).toContain('25000ms')
  })
})

describe('deposit confirmation (spec §Verification step 3)', () => {
  test('a hash that was only submitted, never deposited, is not served', async () => {
    const { handler, store } = await setup({ settlementTimeout: 0.1, pollInterval: 10 })
    const challenge = await get402(handler)

    const unpaid = await present(handler, challenge, HASH)
    expect(unpaid.status).toBe(402)
    if (unpaid.status !== 402) throw new Error('unreachable')
    expect(unpaid.challenge.status).toBe(504)
    expect(mock.quotes.get(DEPOSIT_1)?.submittedTxHashes).toEqual([HASH])
    expect(await store.get(settledMarker(DEPOSIT_1))).toBeNull()
  })

  test('a wrong hash on a non-success terminal is not consumed and does not settle the deposit', async () => {
    const { handler, store } = await setup()
    mock.script({ outcome: 'REFUNDED' })
    const challenge = await get402(handler)
    mock.deposit(DEPOSIT_1, OTHER_HASH)

    const wrong = await problemOf(await present(handler, challenge, HASH))
    expect(wrong.body.type).toBe(problem('verification-failed'))
    expect(await store.get(hashMarker(HASH))).toBeNull()
    expect(await store.get(settledMarker(DEPOSIT_1))).toBeNull()

    const real = await problemOf(await present(handler, challenge, OTHER_HASH))
    expect(real.body.type).toBe(problem('settlement-failed'))
  })

  test('a wrong-hash race does not settle the deposit or strand the observed payer hash', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    mock.deposit(DEPOSIT_1, OTHER_HASH)

    const { body } = await problemOf(await present(handler, challenge, HASH))
    expect(body.type).toBe(problem('verification-failed'))

    // The deposit remains redeemable by the real payer.
    expect((await present(handler, challenge, OTHER_HASH)).status).toBe(200)
  })

  test('a store failure while recording the consumed hash does not mask the receipt', async () => {
    mock = await createOneClickMock()
    const memory = Store.memory()
    const failing = {
      ...memory,
      tryClaim: (key: string, expires: number, owner?: string) => {
        if (key.includes(':hash:')) throw new Error('store down')
        return memory.tryClaim!(key, expires, owner)
      },
    } as Store.AtomicStore
    const { handler } = server({ store: failing })
    const challenge = await get402(handler)

    // The deposit is settled by then: an error here would strand a payer who paid.
    expect((await pay(handler, challenge, HASH)).status).toBe(200)
    await expectRefused(await present(handler, challenge, HASH))
  })
})

describe('expired challenges and the redemption bound', () => {
  test('a deposit presented after expires: payment-expired, then redeemed on the re-issued challenge without paying again', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    mock.deposit(DEPOSIT_1, HASH) // paid in time…

    travel(Date.parse(challenge.expires!) + 60_000) // …presented a minute late
    const { body, response } = await problemOf(await present(handler, challenge, HASH))
    // mppx rejects an expired credential before verify runs…
    expect(body.type).toBe(problem('payment-expired'))
    // …and the retry challenge is for the SAME deposit address with a fresh expires; nothing was minted.
    const reissued = Challenge.fromResponse(response)
    expect(recipientOf(reissued)).toBe(DEPOSIT_1)
    expect(Date.parse(reissued.expires!)).toBeGreaterThan(Date.now())
    // The deposit deadline did not move with it.
    expect(requestOf(reissued).methodDetails.depositDeadline).toBe(
      requestOf(challenge).methodDetails.depositDeadline,
    )
    expect(quotesMinted()).toBe(1)

    expect((await present(handler, reissued, HASH)).status).toBe(200)
  })

  test('an unpaid address cannot be kept alive: a challenge is re-issued only until 24 h after its deposit deadline', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    const deadline = Date.parse(requestOf(challenge).methodDetails.depositDeadline!)

    // Each expired presentation is answered with a fresh `expires` for the same address…
    travel(deadline + 23 * HOUR)
    const late = await problemOf(await present(handler, challenge, HASH))
    expect(late.body.type).toBe(problem('payment-expired'))
    const reissued = Challenge.fromResponse(late.response)
    expect(recipientOf(reissued)).toBe(DEPOSIT_1)

    // …but neither the original nor the re-issued challenge outlives the bound.
    travel(deadline + 24 * HOUR + 1000)
    await expectRefused(await present(handler, reissued, HASH))
    await expectRefused(await present(handler, challenge, HASH))
    expect(quotesMinted()).toBe(1)
    expect(statusCalls()).toBe(0)
  })

  test('a served credential presented to a server with an empty store is refused once its deposit deadline + 24 h has passed', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    expect((await pay(handler, challenge, HASH)).status).toBe(200)
    const deadline = Date.parse(requestOf(challenge).methodDetails.depositDeadline!)

    // Known residual, stated in the README: the settled marker is the only
    // barrier against a second delivery, so an instance whose store lacks it
    // serves the credential again. That is why the store must be durable and
    // shared, and why redemption has an absolute bound.
    const { handler: wiped } = server()
    expect((await present(wiped, challenge, HASH)).status).toBe(200)

    const calls = statusCalls()
    travel(deadline + 24 * HOUR + 1000)
    await expectRefused(await present(server().handler, challenge, HASH))
    expect(statusCalls()).toBe(calls)
  })

  test('a challenge without a deposit deadline (issued before 0.6.0) is not redeemable', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    const { depositDeadline: _, ...methodDetails } = requestOf(challenge).methodDetails
    const legacy = signed({ ...challenge, request: { ...requestOf(challenge), methodDetails } })
    mock.deposit(DEPOSIT_1, HASH)
    await expectRefused(await present(handler, legacy, HASH))
  })
})

describe("adversarial: an echoed challenge must be this route's own", () => {
  test.each([
    ['unsigned (made-up id)', (victim: Issued) => ({ ...victim, id: 'forged' })],
    ['signed with another key', (victim: Issued) => signed(victim, 'x'.repeat(40))],
    [
      'authentic id over tampered terms',
      (victim: Issued) => ({ ...victim, request: { ...requestOf(victim), amount: '1' } }),
    ],
  ] as const)(
    'a forged credential naming a live deposit address (%s) gets nothing signed for it',
    async (_, forge) => {
      const { handler, store } = await setup()
      const victim = await get402(handler)
      const gets = vi.spyOn(store, 'get')

      // The server signed only its static placeholder: not the victim's address, not the forged terms.
      const offered = await expectRefused(await present(handler, forge(victim) as never, HASH))
      expect(Challenge.verify(offered, { secretKey: SECRET })).toBe(true)
      // No quote minted, no store access, no 1Click status call for an unauthenticated credential.
      expect(quotesMinted()).toBe(1)
      expect(gets).not.toHaveBeenCalled()
      expect(statusCalls()).toBe(0)

      // The signed placeholder is not itself redeemable…
      await expectRefused(await present(handler, offered, HASH))
      // …and the victim is unaffected.
      expect((await pay(handler, victim, HASH)).status).toBe(200)
    },
  )

  test('a challenge issued under another realm with the same secret and terms is refused, and the 402 does not name its address', async () => {
    mock = await createOneClickMock()
    // Two deployments of one merchant: same secret, same terms, separate stores.
    const eu = server({ realm: 'eu.example.com' }, { realm: 'eu.example.com' })
    const us = server({ realm: 'us.example.com' }, { realm: 'us.example.com' })
    const challenge = await get402(eu.handler)
    expect(challenge.realm).toBe('eu.example.com')
    expect((await pay(eu.handler, challenge, HASH)).status).toBe(200)

    // Without the check, `us` would sign a challenge of its own for the paid address and serve it too.
    const calls = statusCalls()
    await expectRefused(await present(us.handler, challenge, HASH))
    expect(statusCalls()).toBe(calls)
  })

  test.each([
    'MPP_REALM',
    'FLY_APP_NAME',
    'HEROKU_APP_NAME',
    'RAILWAY_PUBLIC_DOMAIN',
    'RENDER_EXTERNAL_HOSTNAME',
    'VERCEL_URL',
    'WEBSITE_HOSTNAME',
  ])('the method expects the realm mppx signs with when it comes from %s', async (name) => {
    vi.stubEnv(name, 'from-env.example.com')
    const { handler } = await setup()
    const challenge = await get402(handler)
    expect(challenge.realm).toBe('from-env.example.com')
    expect((await pay(handler, challenge, HASH)).status).toBe(200)
  })

  test.each<[string, Partial<charge.Parameters>]>([
    ['externalId', { externalId: 'order-2' }],
    ['description', { description: 'another product' }],
    ['slippageTolerance', { slippageTolerance: 50 }],
    ['amountOut', { amountOut: '2000000' }],
    ['destinationRecipient', { destinationRecipient: 'other.near' }],
    ['destinationAsset', { destinationAsset: 'near:mainnet/nep141:wrap.near' }],
    ['a fixed refundTo', { refundTo: '0x3333333333333333333333333333333333333333' }],
  ])('a challenge for a route that differs only in %s is refused', async (_, difference) => {
    mock = await createOneClickMock()
    const paid = server({ externalId: 'order-1', description: 'a product' })
    const other = server({ externalId: 'order-1', description: 'a product', ...difference })
    const challenge = await get402(paid.handler)
    mock.deposit(recipientOf(challenge), HASH)

    await expectRefused(await present(other.handler, challenge, HASH))
    expect(statusCalls()).toBe(0)
    expect((await present(paid.handler, challenge, HASH)).status).toBe(200)
  })

  test('an authentic challenge for another origin asset is refused', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    const currency = 'eip155:42161/erc20:0x0000000000000000000000000000000000000001'
    const foreign = signed({ ...challenge, request: { ...requestOf(challenge), currency } })
    await expectRefused(await present(handler, foreign, HASH))
    expect(statusCalls()).toBe(0)
  })

  test('where there is no process.env the realm is read from Deno.env, as mppx reads it', async () => {
    mock = await createOneClickMock()
    const scope = globalThis as { process?: unknown; Deno?: unknown }
    const realProcess = scope.process
    let handler: Handler
    try {
      // Seen by user-land code only, and nothing is awaited while it is in place.
      scope.process = undefined
      scope.Deno = {
        env: {
          get: (name: string) => (name === 'MPP_REALM' ? 'from-deno.example.com' : undefined),
        },
      }
      handler = server().handler
    } finally {
      scope.process = realProcess
      delete scope.Deno
    }
    const challenge = await get402(handler)
    expect(challenge.realm).toBe('from-deno.example.com')
    expect((await pay(handler, challenge, HASH)).status).toBe(200)
  })

  describe('a refusal tells the merchant why', () => {
    const refusals = (events: charge.Event[]) =>
      events.flatMap((event) => (event.type === 'credential.refused' ? [event.reason] : []))

    test('a realm given to Mppx.create() but not to charge() shows on the first payment', async () => {
      mock = await createOneClickMock()
      const events: charge.Event[] = []
      const { handler } = server(
        { onEvent: (event) => events.push(event) },
        { realm: 'shop.example.com' },
      )
      await expectRefused(await pay(handler, await get402(handler), HASH))
      expect(refusals(events)).toEqual(['realm'])
    })

    test('every reason is reported', async () => {
      const events: charge.Event[] = []
      const { handler } = await setup({ onEvent: (event) => events.push(event) })
      const challenge = await get402(handler)
      const request = requestOf(challenge)
      const { depositDeadline: _, ...methodDetails } = request.methodDetails

      await present(handler, signed(challenge, 'x'.repeat(40)), HASH)
      await present(handler, signed({ ...challenge, request: { ...request, amount: '1' } }), HASH)
      await present(
        handler,
        signed({ ...challenge, request: { ...request, externalId: 'another-route' } }),
        HASH,
      )
      await present(handler, signed({ ...challenge, request: { ...request, methodDetails } }), HASH)
      expect((await pay(handler, challenge, HASH)).status).toBe(200)
      await present(handler, challenge, HASH)

      // An authentic challenge for other quote terms (amount) is this route's own: it is not refused for its terms.
      expect(refusals(events)).toEqual(['signature', 'terms', 'deadline', 'settled'])
    })
  })

  test('two nearintents offers in one Mppx: each credential reaches its own offer', async () => {
    mock = await createOneClickMock()
    const store = Store.memory()
    const offer = (amountOut: string) =>
      charge({
        originAsset: ARB_USDC,
        destinationAsset: NEAR_USDC,
        destinationRecipient: 'merchant.near',
        refundTo: '0x2527D02599Ba641c19FEa793cD0F9a6e8457C317',
        amountOut,
        oneClick: { baseUrl: mock.url },
        secretKey: SECRET,
        store,
        settlementTimeout: 5,
        pollInterval: 5,
      })
    const handler = Mppx.create({
      secretKey: SECRET,
      methods: [offer('1000000'), offer('2000000')],
    }).charge({}) as unknown as Handler

    const result = await handler(new Request(URL_))
    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error('unreachable')
    const offers = Challenge.fromResponseList(result.challenge) as Issued[]
    expect(offers.map((c) => requestOf(c).methodDetails.amountOut)).toEqual(['1000000', '2000000'])
    expect((await pay(handler, offers[1]!, HASH)).status).toBe(200)
    expect((await pay(handler, offers[0]!, OTHER_HASH)).status).toBe(200)
  })

  test('standalone verification applies the same checks: a settled or foreign challenge is not verified', async () => {
    mock = await createOneClickMock()
    const here = server({ realm: 'here.example.com' }, { realm: 'here.example.com' })
    const there = server(
      { externalId: 'elsewhere', realm: 'here.example.com' },
      { realm: 'here.example.com' },
    )
    const challenge = await get402(here.handler)
    mock.deposit(recipientOf(challenge), HASH)
    const credential = Credential.from({ challenge, payload: { type: 'hash', hash: HASH } })

    // mppx's standalone path runs no request hook, so verify() itself has to refuse.
    await expect(there.mppx.verifyCredential(credential)).rejects.toThrow(/no redeemable deposit/)
    await expect(here.mppx.verifyCredential(credential)).resolves.toMatchObject({
      status: 'success',
    })
    await expect(here.mppx.verifyCredential(credential)).rejects.toThrow(/no redeemable deposit/)
  })
})

describe('adversarial: the deposit address is private and settles once', () => {
  test("a second requester presenting the first payer's hash is not served, and cannot block the payer", async () => {
    const { handler } = await setup({ settlementTimeout: 0.3, pollInterval: 10 })
    const payer = await get402(handler)
    const attacker = await get402(handler)
    expect(recipientOf(attacker)).not.toBe(recipientOf(payer))

    // The attacker's request is still polling its own (empty) address while the payer presents.
    const theft = present(handler, attacker, HASH)
    expect((await pay(handler, payer, HASH)).status).toBe(200)

    const stolen = await theft
    expect(stolen.status).toBe(402)
    if (stolen.status !== 402) throw new Error('unreachable')
    expect(stolen.challenge.status).toBe(504)
  })

  test('one hash presented against two deposit addresses redeems only the one it paid', async () => {
    const { handler } = await setup()
    const paid = await get402(handler)
    mock.script({ statuses: ['REFUNDED'] }) // an address in a terminal state that never saw the hash
    const other = await get402(handler)
    mock.deposit(recipientOf(paid), HASH)

    const wrong = await problemOf(await present(handler, other, HASH))
    expect(wrong.body.type).toBe(problem('verification-failed'))
    // Not consumed by the unrelated presentation.
    expect((await present(handler, paid, HASH)).status).toBe(200)
    // Consumed now: a third address that 1Click would list it for still refuses it.
    const { body } = await problemOf(await pay(handler, await get402(handler), HASH))
    expect(body.type).toBe(problem('invalid-challenge'))
  })

  test('N distinct observed hashes presented concurrently: exactly one receipt', async () => {
    const hashes = [1, 2, 3, 4, 5].map((n) => `0x${String(n).repeat(64)}`)
    const { handler } = await setup()
    const challenge = await get402(handler)
    for (const hash of hashes) mock.deposit(DEPOSIT_1, hash)

    const results = await Promise.all(hashes.map((hash) => present(handler, challenge, hash)))
    expect(results.filter((result) => result.status === 200)).toHaveLength(1)

    // Sequentially afterwards as well.
    await expectRefused(await present(handler, challenge, hashes[4]!))
  })

  test('…also when every in-flight lease has lapsed: settlement itself is the atomic gate', async () => {
    const hashes = [1, 2, 3, 4, 5].map((n) => `0x${String(n).repeat(64)}`)
    mock = await createOneClickMock()
    const memory = Store.memory()
    // A store on which every in-flight claim succeeds, as if each lease had already expired.
    const lapsed = {
      ...memory,
      tryClaim: (key: string, expires: number, owner?: string) =>
        key.includes(':claim:') ? true : memory.tryClaim!(key, expires, owner),
    } as Store.AtomicStore
    const events: charge.Event[] = []
    const { handler } = server({ store: lapsed, onEvent: (event) => events.push(event) })
    const challenge = await get402(handler)
    for (const hash of hashes) mock.deposit(DEPOSIT_1, hash)

    const results = await Promise.all(hashes.map((hash) => present(handler, challenge, hash)))
    expect(results.filter((result) => result.status === 200)).toHaveLength(1)
    // All five polled to SUCCESS; four lost the transition and are told it is final.
    expect(mock.requests.filter((r) => r.path === '/v0/deposit/submit')).toHaveLength(5)
    // The merchant sees one sale: only the request that settles reports the outcome.
    expect(events.filter((event) => event.type === 'settlement.terminal')).toHaveLength(1)
    for (const result of results.filter((result) => result.status !== 200))
      expect((await problemOf(result)).body.type).toBe(problem('invalid-challenge'))
  })

  test('504, then the same credential again: one quote, one receipt, and a further replay is refused', async () => {
    const { handler } = await setup({ settlementTimeout: 0.1, pollInterval: 10 })
    mock.script({ statuses: ['PROCESSING'] })
    const challenge = await get402(handler)
    mock.deposit(DEPOSIT_1, HASH)
    const send = () => present(handler, challenge, HASH)

    const pending = await send()
    expect(pending.status).toBe(402)
    if (pending.status !== 402) throw new Error('unreachable')
    expect(pending.challenge.status).toBe(504)
    // The 504 repeats the paid address (never a new one to pay).
    expect(recipientOf(Challenge.fromHeaders(pending.challenge.headers))).toBe(DEPOSIT_1)

    mock.setStatuses(DEPOSIT_1, ['SUCCESS'])
    expect((await send()).status).toBe(200)
    await expectRefused(await send())
    expect(quotesMinted()).toBe(1)
  })

  test('no issue-time state: a challenge issued before a restart (empty store) is still redeemable', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    const restarted = server().handler
    expect((await pay(restarted, challenge, HASH)).status).toBe(200)
    expect(quotesMinted()).toBe(1)
  })
})

describe("mppx's client fetch loop never pays a deposit address twice", () => {
  /** A fetch that reaches `handler` in-process. */
  function serverFetch(handler: Handler) {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const result = await handler(new Request(input, init))
      if (result.status === 402) return result.challenge
      return result.withReceipt(Response.json({ ok: true }))
    }) as typeof globalThis.fetch
  }

  /** An mppx client on `fetch` whose deposits land on the mock's chain, recording each one. */
  function payingClient(fetch: typeof globalThis.fetch, confirmationMs = 0) {
    const deposits: string[] = []
    const client = ClientMppx.create({
      polyfill: false,
      fetch,
      methods: [
        clientCharge({
          policy: { maxAmountIn: { [ARB_USDC]: '2000000' } },
          sendDeposit: async ({ request }) => {
            deposits.push(request.recipient)
            const hash = `0x${String(deposits.length).padStart(64, '0')}`
            mock.deposit(request.recipient, hash)
            if (confirmationMs) await new Promise((resolve) => setTimeout(resolve, confirmationMs))
            return hash
          },
        }),
      ],
    })
    return { client, deposits }
  }

  test('a refunded deposit is not paid again; the payer settles on a fresh quote', async () => {
    const { handler } = await setup()
    mock.script({ outcome: 'REFUNDED' })
    const { client, deposits } = payingClient(serverFetch(handler))

    // The 402 that reports the refund repeats the spent address; the client
    // presents its hash again instead of paying, and stops at invalid-challenge.
    const refunded = await client.fetch(URL_)
    expect(refunded.status).toBe(402)
    expect(((await refunded.json()) as { type: string }).type).toBe(problem('invalid-challenge'))
    expect(deposits).toHaveLength(1)

    // The next request is a new purchase at a new address.
    expect((await client.fetch(URL_)).status).toBe(200)
    expect(new Set(deposits).size).toBe(2)
  })

  test("payers sharing one client never settle on each other's deposit", async () => {
    const { handler } = await setup({ settlementTimeout: 0.2, pollInterval: 20 })
    const sent = new Map<string, string[]>()
    const wallet = (letter: string): clientCharge.EvmWalletClient => ({
      account: { address: `0x${letter.repeat(40)}` },
      chain: { id: 42161 },
      async sendTransaction() {
        const hash = `0x${letter.repeat(64)}`
        sent.set(letter, [...(sent.get(letter) ?? []), hash])
        mock.deposit([...mock.quotes.keys()].at(-1)!, hash)
        // Payer a's deposit meets a 1Click outage, so its deposit stays unsettled.
        if (letter === 'a') mock.failNextRequests(1000)
        return hash
      },
    })
    const client = ClientMppx.create({
      polyfill: false,
      fetch: serverFetch(handler),
      methods: [clientCharge({ policy: { maxAmountIn: { [ARB_USDC]: '2000000' } } })],
    })

    const first = await client.fetch(URL_, { context: { walletClient: wallet('a') } })
    expect(first.status).toBe(503)
    mock.failNextRequests(0)

    const second = await client.fetch(URL_, { context: { walletClient: wallet('b') } })
    expect(second.status).toBe(200)
    expect(sent.get('b')).toHaveLength(1)
    const receipt = Receipt.fromResponse(second) as Types.NearIntentsReceipt
    expect(receipt.originTxHash).toBe(sent.get('b')?.[0])
  })

  // resume() takes the challenge the server re-issued for the same deposit and
  // presents the hash on it. The `mppx-latest` CI job depends on that: from
  // 0.23.5, which this package does not support yet, mppx's client stops at
  // payment-expired instead of following the challenge itself.
  test('a deposit made in time but presented after expires is redeemed in the same fetch, without a second payment', async () => {
    const { mppx } = await setup()
    // Rolling 300 ms expires (a route is created per request, as in the examples).
    const handler = ((request: Request) =>
      mppx.charge({ expires: new Date(Date.now() + 300).toISOString() })(request)) as Handler
    const problems: string[] = []
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await serverFetch(handler)(input, init)
      if (response.status === 402)
        problems.push(((await response.clone().json()) as { type: string }).type.split('/').pop()!)
      return response
    }) as typeof globalThis.fetch
    const { client, deposits } = payingClient(resume(fetch), 400) // confirmation outlasts expires

    const response = await client.fetch(URL_)
    expect(problems).toEqual(['payment-required', 'payment-expired'])
    expect(response.status).toBe(200)
    expect(deposits).toHaveLength(1)
    expect(quotesMinted()).toBe(1)
  })

  // The ordinary case on a slow origin: the deposit takes longer to settle than `expires`.
  test('a challenge that expires while its deposit settles: 504, payment-expired, then the receipt for the same deposit', async () => {
    const { mppx } = await setup({ settlementTimeout: 0.1, pollInterval: 10 })
    mock.script({ statuses: ['PROCESSING'] })
    // Rolling 500 ms expires: the first presentation is in time, the next one is not.
    const handler = ((request: Request) =>
      mppx.charge({ expires: new Date(Date.now() + 500).toISOString() })(request)) as Handler
    const answers: string[] = []
    const observing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await serverFetch(handler)(input, init)
      const problem =
        response.status === 402
          ? ((await response.clone().json()) as { type: string }).type.split('/').pop()
          : undefined
      answers.push(problem ?? String(response.status))
      // The swap completes while the client holds a credential that has expired.
      if (problem === 'payment-expired') mock.setStatuses(DEPOSIT_1, ['SUCCESS'])
      if (response.status !== 504) return response
      const headers = new Headers(response.headers)
      headers.delete('retry-after') // the wrapper would wait the 5 seconds it asks for
      return new Response(response.body, { status: 504, headers })
    }) as typeof globalThis.fetch
    const { client, deposits } = payingClient(resume(observing, { delayMs: 600 }))

    expect((await client.fetch(URL_)).status).toBe(200)
    expect(answers).toEqual(['payment-required', '504', 'payment-expired', '200'])
    expect(deposits).toEqual([DEPOSIT_1])
    expect(quotesMinted()).toBe(1)
  })

  // README: `policy.maxAmountIn` caps each deposit; an mppx Budget caps their sum.
  test('the cap is per deposit: an mppx Budget is what bounds one fetch that is asked to pay again and again', async () => {
    const { handler } = await setup()
    // A server that answers every request, paid or not, with a fresh challenge at a new address.
    const greedy = (async () => {
      const result = await handler(new Request(URL_))
      if (result.status !== 402) throw new Error('unreachable')
      return result.challenge
    }) as typeof globalThis.fetch
    const client = (authorize?: ReturnType<typeof Budget.create>) => {
      const deposits: string[] = []
      const mppx = ClientMppx.create({
        polyfill: false,
        fetch: greedy,
        ...(authorize && { authorize }),
        methods: [
          clientCharge({
            policy: { maxAmountIn: { [ARB_USDC]: '2000000' } },
            sendDeposit: async ({ request }) => {
              deposits.push(request.recipient)
              return `0x${String(deposits.length).padStart(64, '0')}`
            },
          }),
        ],
      })
      return { deposits, mppx }
    }

    // Each of the three rounds of mppx's fetch loop is within the cap.
    const capped = client()
    await capped.mppx.fetch(URL_)
    expect(capped.deposits).toHaveLength(3)

    // A budget for one deposit of this asset refuses the second.
    const budget = Budget.create({
      total: { network: 'nearintents', asset: ARB_USDC, amount: 1_500_000n },
    })
    const budgeted = client(budget)
    await expect(budgeted.mppx.fetch(URL_)).rejects.toThrow()
    expect(budgeted.deposits).toHaveLength(1)
    expect(budget.spent().amount).toBe(1_010_000n)
  })

  // Left to itself, mppx's fetch loop builds a second credential for the re-issued
  // challenge and so authorizes the same deposit twice. resume() presents below it.
  test('with resume(), a deposit redeemed after expires is counted once against an mppx Budget', async () => {
    const { mppx } = await setup()
    // Rolling 300 ms expires; the deposit takes 400 ms to confirm.
    const handler = ((request: Request) =>
      mppx.charge({ expires: new Date(Date.now() + 300).toISOString() })(request)) as Handler
    const budget = Budget.create({
      total: { network: 'nearintents', asset: ARB_USDC, amount: 1_500_000n },
    })
    const client = ClientMppx.create({
      polyfill: false,
      fetch: resume(serverFetch(handler)),
      authorize: budget,
      methods: [
        clientCharge({
          policy: { maxAmountIn: { [ARB_USDC]: '2000000' } },
          sendDeposit: async ({ request }) => {
            mock.deposit(request.recipient, HASH)
            await new Promise((resolve) => setTimeout(resolve, 400))
            return HASH
          },
        }),
      ],
    })

    expect((await client.fetch(URL_)).status).toBe(200)
    expect(budget.spent().amount).toBe(1_010_000n)
  })

  test('with the resume wrapper, a 504 followed by success makes exactly one deposit', async () => {
    const { handler } = await setup({ settlementTimeout: 0.1, pollInterval: 10 })
    mock.script({ statuses: ['PROCESSING'] })
    const statuses: number[] = []
    const observing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await serverFetch(handler)(input, init)
      statuses.push(response.status)
      if (response.status !== 504) return response
      // The swap completes while the client waits to present the credential again.
      mock.setStatuses(DEPOSIT_1, ['SUCCESS'])
      const headers = new Headers(response.headers)
      headers.delete('retry-after') // the wrapper would wait the 5 seconds it asks for
      return new Response(response.body, { status: 504, headers })
    }) as typeof globalThis.fetch
    const { client, deposits } = payingClient(resume(observing, { delayMs: 10 }))

    expect((await client.fetch(URL_)).status).toBe(200)
    expect(statuses).toEqual([402, 504, 200])
    expect(deposits).toEqual([DEPOSIT_1])
    expect(quotesMinted()).toBe(1)
  })

  // README: a `sendDeposit` callback may resolve as soon as its deposit is sent.
  test('a deposit presented before 1Click has seen it answers 504; the same credential redeems it once it lands', async () => {
    const { handler } = await setup({ settlementTimeout: 0.2, pollInterval: 10 })
    const statuses: number[] = []
    const observing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await serverFetch(handler)(input, init)
      statuses.push(response.status)
      if (response.status !== 504) return response
      // The deposit lands, and 1Click sees it, while the client waits to present again.
      mock.deposit(DEPOSIT_1, HASH)
      const headers = new Headers(response.headers)
      headers.delete('retry-after') // the wrapper would wait the 5 seconds it asks for
      return new Response(response.body, { status: 504, headers })
    }) as typeof globalThis.fetch
    let sends = 0
    const client = ClientMppx.create({
      polyfill: false,
      fetch: resume(observing, { delayMs: 10 }),
      methods: [
        clientCharge({
          policy: { maxAmountIn: { [ARB_USDC]: '2000000' } },
          // Sent, not confirmed: nothing has reached 1Click when the hash is presented.
          sendDeposit: async () => {
            sends++
            return HASH
          },
        }),
      ],
    })

    expect((await client.fetch(URL_)).status).toBe(200)
    expect(statuses).toEqual([402, 504, 200])
    expect(sends).toBe(1)
    expect(quotesMinted()).toBe(1)
  })

  test('without it, a deposit interrupted by a 1Click outage is only redeemed by presenting the SAME credential again', async () => {
    const { handler } = await setup({ settlementTimeout: 0.2, pollInterval: 20 })
    // Record the paid credential, as a caller that does not use resume() has to after a 5xx.
    let paidCredential: string | undefined
    const recording = ((input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      paidCredential = request.headers.get('authorization') ?? paidCredential
      if (paidCredential) mock.failNextRequests(1000)
      return serverFetch(handler)(request)
    }) as typeof globalThis.fetch
    const { client, deposits } = payingClient(recording)

    expect((await client.fetch(URL_)).status).toBe(503)
    mock.failNextRequests(0)

    // A credential-less retry is a NEW purchase: it is handed a different
    // address, so `client.fetch(URL_)` here would pay a second time.
    expect(recipientOf(await get402(handler))).not.toBe(deposits[0])

    const retry = await handler(new Request(URL_, { headers: { authorization: paidCredential! } }))
    expect(retry.status).toBe(200)
    expect(deposits).toHaveLength(1)
  })
})
