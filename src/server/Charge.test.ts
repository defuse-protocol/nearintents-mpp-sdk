import { Challenge, Receipt, Store } from 'mppx'
import { Mppx as ClientMppx } from 'mppx/client'
import { Mppx } from 'mppx/server'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createOneClickMock, type OneClickMock } from '../../test/OneClickMock.js'
import { charge as clientCharge } from '../client/Charge.js'
import type { SwapDetails } from '../internal/OneClick.js'
import type * as Types from '../Types.js'
import { charge } from './Charge.js'

const URL_ = 'https://api.example.com/resource'
const SECRET = 'e2e-secret-key-of-at-least-32-bytes!'
const ARB_USDC = 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831'
const NEAR_USDC =
  'near:mainnet/nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1'
const HASH = '0x9bcff372aee89b648c922b850573b22387c31d693079f5e37cd255814e2d615a'
/** The mock's first deposit address for an eip155 origin. */
const DEPOSIT_1 = '0x0000000000000000000000000000000000000001'
/** A response deadline later than the requested one, as 1Click returns. */
const laterDeadline = () => new Date(Date.now() + 3 * 24 * 3_600_000).toISOString()

let mock: OneClickMock

afterEach(() => {
  mock?.close()
})

async function setup({ oneClick, ...overrides }: Partial<charge.Parameters> = {}) {
  mock = await createOneClickMock()
  const store = Store.memory()
  const method = charge({
    originAsset: ARB_USDC,
    destinationAsset: NEAR_USDC,
    destinationRecipient: 'merchant.near',
    refundTo: '0x2527D02599Ba641c19FEa793cD0F9a6e8457C317',
    amountOut: '1000000',
    oneClick: { baseUrl: mock.url, ...oneClick },
    store,
    settlementTimeout: 5,
    pollInterval: 5,
    ...overrides,
  })
  const mppx = Mppx.create({ secretKey: SECRET, methods: [method] })
  const handler = mppx.charge({})
  return { handler, store }
}

type Handler = Awaited<ReturnType<typeof setup>>['handler']

async function get402(handler: Handler, init?: RequestInit) {
  const result = await handler(new Request(URL_, init))
  expect(result.status).toBe(402)
  if (result.status !== 402) throw new Error('unreachable')
  return Challenge.fromResponse(result.challenge)
}

async function credentialFor(challenge: Awaited<ReturnType<typeof get402>>, hash: string) {
  const client = clientCharge()
  return client.createCredential({ challenge, context: { hash } } as never)
}

async function pay(handler: Handler, challenge: Awaited<ReturnType<typeof get402>>, hash: string) {
  const authorization = await credentialFor(challenge, hash)
  return handler(new Request(URL_, { headers: { authorization } }))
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

describe('402 → deposit → credential → 200 + receipt (success path)', () => {
  test('full flow with a spec-conformant challenge and extended receipt', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)

    // Challenge surface (spec §Request Schema): unique deposit address as
    // recipient, EXACT_OUTPUT legs, expires present.
    const request = challenge.request as Types.ChargeRequest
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

  test('quote cache: repeated 402s reuse one wet quote (same deposit address)', async () => {
    const { handler } = await setup()
    mock.script({ deadline: laterDeadline() })
    const first = await get402(handler)
    const second = await get402(handler)
    expect((second.request as Types.ChargeRequest).recipient).toBe(
      (first.request as Types.ChargeRequest).recipient,
    )
    expect(mock.requests.filter((r) => r.path === '/v0/quote')).toHaveLength(1)
  })

  test('a quote is not reused past its requested deadline, even when 1Click returns a later one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const { handler } = await setup()
      mock.script({ deadline: laterDeadline() })
      const first = await get402(handler)

      vi.setSystemTime(Date.now() + 3 * 3_600_000)
      const second = await get402(handler)
      expect((second.request as Types.ChargeRequest).recipient).not.toBe(
        (first.request as Types.ChargeRequest).recipient,
      )
      expect(mock.requests.filter((r) => r.path === '/v0/quote')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  test('a quote is not reused once less than half the deadline buffer is left', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const { handler } = await setup()
      mock.script({ deadline: laterDeadline() })
      const first = await get402(handler)

      // Defaults: 300 s expires window, 900 s buffer, so the requested deadline
      // is 1200 s out; at 500 s only 400 s would remain past a new expires.
      vi.setSystemTime(Date.now() + 500_000)
      const second = await get402(handler)
      expect((second.request as Types.ChargeRequest).recipient).not.toBe(
        (first.request as Types.ChargeRequest).recipient,
      )
    } finally {
      vi.useRealTimers()
    }
  })

  test('every minted quote carries the "mpp" distribution-channel referral by default', async () => {
    const { handler } = await setup()
    await get402(handler)
    const quoteRequest = mock.requests.find((r) => r.path === '/v0/quote')
    expect(quoteRequest).toBeDefined()
    expect((quoteRequest!.body as { referral?: string }).referral).toBe('mpp')
  })

  test('the referral is overridable per method instance', async () => {
    const { handler } = await setup({ referral: 'custom-partner' })
    await get402(handler)
    const quoteRequest = mock.requests.find((r) => r.path === '/v0/quote')
    expect(quoteRequest).toBeDefined()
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
    expect(terminal).toMatchObject({ status: 'SUCCESS', originTxHash: HASH })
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
    const result = await pay(handler, challenge, HASH)
    expect(result.status).toBe(402)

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

    expect((first.request as Types.ChargeRequest).methodDetails.refundTo).toBe(payerA)
    expect((second.request as Types.ChargeRequest).methodDetails.refundTo).toBe(payerB)
    expect((second.request as Types.ChargeRequest).recipient).not.toBe(
      (first.request as Types.ChargeRequest).recipient,
    )
    const quoteRequests = mock.requests
      .filter((request) => request.path === '/v0/quote')
      .map((request) => (request.body as { refundTo: string }).refundTo)
    expect(quoteRequests).toEqual([payerA, payerB])
  })

  test('per-request refund resolver fails closed when payer context is missing', async () => {
    const { handler } = await setup({ refundTo: () => '' })
    await expect(handler(new Request(URL_))).rejects.toThrow(/must know the payer refund address/)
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
      ...overrides,
    })

  test('fails fast when the replay store is not atomic', () => {
    const nonAtomicStore = {
      async get() {
        return null
      },
      async put() {},
      async delete() {},
    }
    expect(() => create({ store: nonAtomicStore as never })).toThrow(/atomic store/)
  })

  test('fails fast on unsafe timeout, polling, and slippage values', () => {
    expect(() => create({ settlementTimeout: 0 })).toThrow(/settlementTimeout/)
    expect(() => create({ pollInterval: -1 })).toThrow(/pollInterval/)
    expect(() => create({ oneClick: { requestTimeoutMs: 0 } })).toThrow(
      /oneClick\.requestTimeoutMs/,
    )
    expect(() => create({ slippageTolerance: 10_001 })).toThrow(/slippageTolerance/)
  })
})

describe('non-success terminals → 402 with mapped problem type + fresh-challenge recovery', () => {
  test.each([
    ['REFUNDED', 'https://paymentauth.org/problems/settlement-failed'],
    ['FAILED', 'https://paymentauth.org/problems/settlement-failed'],
    ['INCOMPLETE_DEPOSIT', 'https://paymentauth.org/problems/payment-insufficient'],
  ] as const)('%s maps to %s', async (outcome, problemType) => {
    const { handler } = await setup()
    mock.script({ outcome })
    const challenge = await get402(handler)

    const { body } = await problemOf(await pay(handler, challenge, HASH))
    expect(body.type).toBe(problemType)

    // Recovery: the next request mints a fresh quote (new deposit address)…
    const fresh = await get402(handler)
    expect((fresh.request as Types.ChargeRequest).recipient).not.toBe(
      (challenge.request as Types.ChargeRequest).recipient,
    )
    // …and the spent hash is permanently consumed, even against the fresh challenge.
    const { body: replayBody } = await problemOf(await pay(handler, fresh, HASH))
    expect(replayBody.type).toBe('https://paymentauth.org/problems/verification-failed')
  })
})

describe('replay protection', () => {
  test('a settled credential cannot be replayed', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    const authorization = await credentialFor(challenge, HASH)

    const first = await handler(new Request(URL_, { headers: { authorization } }))
    expect(first.status).toBe(200)

    const replay = await handler(new Request(URL_, { headers: { authorization } }))
    const { body } = await problemOf(replay)
    expect(body.type).toBe('https://paymentauth.org/problems/invalid-challenge')
  })

  test('a consumed hash is rejected against a brand-new challenge', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    expect((await pay(handler, challenge, HASH)).status).toBe(200)

    const fresh = await get402(handler)
    const { body } = await problemOf(await pay(handler, fresh, HASH))
    expect(body.type).toBe('https://paymentauth.org/problems/verification-failed')
  })

  test('hex replay keys ignore case and the optional 0x prefix', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    expect((await pay(handler, challenge, HASH)).status).toBe(200)

    const fresh = await get402(handler)
    const equivalent = HASH.slice(2).toUpperCase()
    const { body } = await problemOf(await pay(handler, fresh, equivalent))
    expect(body.type).toBe('https://paymentauth.org/problems/verification-failed')
  })

  test('case-sensitive NEAR hashes do not collide in the replay store', async () => {
    const { handler } = await setup({
      originAsset: NEAR_USDC,
      destinationAsset: ARB_USDC,
      destinationRecipient: '0x2527D02599Ba641c19FEa793cD0F9a6e8457C317',
      refundTo: 'merchant.near',
    })
    const first = await get402(handler)
    expect((await pay(handler, first, 'AbCDefghijk123456789')).status).toBe(200)

    const second = await get402(handler)
    expect((await pay(handler, second, 'aBCDefghijk123456789')).status).toBe(200)
  })

  test('concurrency: the same credential presented twice settles exactly once', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)
    const authorization = await credentialFor(challenge, HASH)

    const [a, b] = await Promise.all([
      handler(new Request(URL_, { headers: { authorization } })),
      handler(new Request(URL_, { headers: { authorization } })),
    ])
    const statuses = [a.status, b.status].sort()
    expect(statuses).toEqual([200, 402])
  })

  test('an expired in-flight lease is reclaimable (crashed settlement recovery)', async () => {
    const { handler, store } = await setup()
    const challenge = await get402(handler)
    // Simulate a crashed settlement that left a stale in-flight claim.
    await store.put(`nearintents-mpp-sdk:hash:eip155:42161:${HASH.slice(2).toLowerCase()}`, {
      state: 'inflight',
      leaseUntil: Date.now() - 1000,
    })
    expect((await pay(handler, challenge, HASH)).status).toBe(200)
  })
})

describe('quote rotation → binding mismatch → fresh challenge (client recovery)', () => {
  test('a credential for a rotated (spent) quote gets 402 invalid-challenge with a new deposit address', async () => {
    const { handler, store } = await setup()
    const challenge = await get402(handler)
    const spent = (challenge.request as Types.ChargeRequest).recipient

    // Simulate rotation: the quote behind the echoed challenge is spent.
    const key = `nearintents-mpp-sdk:deposit:${spent}`
    const deposit = (await store.get(key)) as Record<string, unknown>
    await store.put(key, { ...deposit, state: 'settled' })

    const { body, response } = await problemOf(await pay(handler, challenge, HASH))
    expect(body.type).toBe('https://paymentauth.org/problems/invalid-challenge')

    // The 402 carries a freshly minted challenge the client can pay.
    const fresh = Challenge.fromResponse(response)
    const freshRecipient = (fresh.request as Types.ChargeRequest).recipient
    expect(freshRecipient).not.toBe(spent)
    expect((await pay(handler, fresh, HASH)).status).toBe(200)
  })
})

describe('backend unavailability and settlement timeout (5xx, never verification-failed)', () => {
  test('1Click down during settlement → 503; the same credential succeeds after recovery', async () => {
    const { handler } = await setup({ settlementTimeout: 0.2, pollInterval: 20 })
    const challenge = await get402(handler)
    const authorization = await credentialFor(challenge, HASH)

    mock.failNextRequests(1000)
    const down = await handler(new Request(URL_, { headers: { authorization } }))
    expect(down.status).toBe(402) // wrapper status; the HTTP response carries 503
    if (down.status !== 402) throw new Error('unreachable')
    expect(down.challenge.status).toBe(503)

    mock.failNextRequests(0)
    const retry = await handler(new Request(URL_, { headers: { authorization } }))
    expect(retry.status).toBe(200)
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
    const recipient = (challenge.request as Types.ChargeRequest).recipient
    const authorization = await credentialFor(challenge, HASH)

    const pending = await handler(new Request(URL_, { headers: { authorization } }))
    expect(pending.status).toBe(402)
    if (pending.status !== 402) throw new Error('unreachable')
    expect(pending.challenge.status).toBe(504)

    mock.setStatuses(recipient, ['SUCCESS'])
    const retry = await handler(new Request(URL_, { headers: { authorization } }))
    expect(retry.status).toBe(200)
  })
})

describe('deposit confirmation (spec §Verification step 3)', () => {
  test('a wrong hash on a non-success terminal is not consumed and does not retire the quote', async () => {
    const { handler, store } = await setup()
    const observedHash = '0x1111111111111111111111111111111111111111111111111111111111111111'
    mock.script({ outcome: 'REFUNDED', originTxHashes: [observedHash] })
    const challenge = await get402(handler)

    const wrong = await problemOf(await pay(handler, challenge, HASH))
    expect(wrong.body.type).toBe('https://paymentauth.org/problems/verification-failed')
    expect(await store.get(`nearintents-mpp-sdk:hash:eip155:42161:${HASH.slice(2)}`)).toBeNull()

    const real = await problemOf(await pay(handler, challenge, observedHash))
    expect(real.body.type).toBe('https://paymentauth.org/problems/settlement-failed')
  })

  test('a wrong-hash race does not retire the quote or strand the observed payer hash', async () => {
    const { handler } = await setup()
    const observedHash = '0x1111111111111111111111111111111111111111111111111111111111111111'
    mock.script({
      originTxHashes: [observedHash],
    })
    const challenge = await get402(handler)

    const { body } = await problemOf(await pay(handler, challenge, HASH))
    expect(body.type).toBe('https://paymentauth.org/problems/verification-failed')

    // The terminal quote remains recoverable by the real payer rather than
    // being retired by the unrelated credential.
    expect((await pay(handler, challenge, observedHash)).status).toBe(200)
  })

  test('a wrong-hash race takes the terminal quote out of the cache for new payers', async () => {
    const { handler } = await setup()
    const observedHash = '0x1111111111111111111111111111111111111111111111111111111111111111'
    mock.script({
      originTxHashes: [observedHash],
    })
    const challenge = await get402(handler)
    const recipient = (challenge.request as Types.ChargeRequest).recipient

    const { body } = await problemOf(await pay(handler, challenge, HASH))
    expect(body.type).toBe('https://paymentauth.org/problems/verification-failed')

    // The backend already reached a terminal state for this deposit address,
    // so a new payer must not be handed it from the quote cache.
    const fresh = await get402(handler)
    expect((fresh.request as Types.ChargeRequest).recipient).not.toBe(recipient)

    // The real payer can still present the observed transaction.
    expect((await pay(handler, challenge, observedHash)).status).toBe(200)
  })

  // Deviation from draft-01 (README): SUCCESS needs swap evidence.
  test('a SUCCESS with the no-payout signature answers payment-insufficient and spends the deposit', async () => {
    const { handler, store } = await setup()
    mock.script({ noSwap: true })
    const challenge = await get402(handler)
    const recipient = (challenge.request as Types.ChargeRequest).recipient

    const { body } = await problemOf(await pay(handler, challenge, HASH))
    expect(body.type).toBe('https://paymentauth.org/problems/payment-insufficient')
    expect(body.detail).toContain('deposit of 10')
    expect(body.detail).toContain('was not swapped')
    expect(body.detail).toContain('was not refunded automatically')
    expect(body.detail).toContain('do not send more funds to this address')
    expect(await store.get(`nearintents-mpp-sdk:hash:eip155:42161:${HASH.slice(2)}`)).toEqual({
      state: 'consumed',
    })
    const deposit = (await store.get(`nearintents-mpp-sdk:deposit:${recipient}`)) as {
      state?: string
    } | null
    expect(deposit?.state).toBe('settled')
  })

  test.each<[string, SwapDetails]>([
    ['an output amount but no intent hash', { intentHashes: [] }],
    ['an intent hash but no output amount', { amountOut: null, destinationChainTxHashes: [] }],
    ['an empty intent hash', { intentHashes: [''] }],
    ['a destination hash only', { amountOut: null, intentHashes: [] }],
  ])(
    'a SUCCESS with %s is retried, not refused: 503, then the same credential gets 200',
    async (_, swapDetails) => {
      const { handler, store } = await setup()
      mock.script({ statuses: [{ status: 'SUCCESS', swapDetails }, 'SUCCESS'] })
      const challenge = await get402(handler)
      const recipient = (challenge.request as Types.ChargeRequest).recipient
      const authorization = await credentialFor(challenge, HASH)

      const first = await handler(new Request(URL_, { headers: { authorization } }))
      expect(first.status).toBe(402)
      if (first.status !== 402) throw new Error('unreachable')
      expect(first.challenge.status).toBe(503)
      expect(await store.get(`nearintents-mpp-sdk:hash:eip155:42161:${HASH.slice(2)}`)).toBeNull()
      const deposit = (await store.get(`nearintents-mpp-sdk:deposit:${recipient}`)) as {
        state?: string
      } | null
      expect(deposit?.state).toBe('active')

      const retry = await handler(new Request(URL_, { headers: { authorization } }))
      expect(retry.status).toBe(200)
    },
  )

  // Deviation from draft-01 (README): the reference may be the NEAR intent hash.
  test('a SUCCESS with no destination hash answers 200 with the intent hash as reference', async () => {
    const { handler } = await setup()
    mock.script({
      swapDetails: { destinationChainTxHashes: [], nearTxHashes: ['mock-near-hash'] },
    })
    const challenge = await get402(handler)
    const recipient = (challenge.request as Types.ChargeRequest).recipient

    const result = await pay(handler, challenge, HASH)
    expect(result.status).toBe(200)
    if (result.status !== 200) throw new Error('unreachable')
    const receipt = Receipt.fromResponse(
      result.withReceipt(Response.json({})),
    ) as Types.NearIntentsReceipt
    expect(receipt.reference).toBe(`mock-intent-${recipient}`)
  })
})

describe('expired challenges', () => {
  test('a deposit presented after expires is rejected with payment-expired', async () => {
    const { handler } = await setup()
    const challenge = await get402(handler)

    const expired = Challenge.fromMethod((await import('../Methods.js')).charge, {
      realm: challenge.realm,
      request: challenge.request as Types.ChargeRequest,
      secretKey: SECRET,
      expires: new Date(Date.now() - 60_000).toISOString(),
    })
    // Built directly (a conformant client refuses to pay past expires).
    const { Credential } = await import('mppx')
    const authorization = Credential.serialize(
      Credential.from({ challenge: expired, payload: { type: 'hash', hash: HASH } }),
    )
    const result = await handler(new Request(URL_, { headers: { authorization } }))
    const { body } = await problemOf(result)
    expect(body.type).toBe('https://paymentauth.org/problems/payment-expired')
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

  /** An mppx client whose fetch reaches `handler`, recording every deposit it makes. */
  function payingClient(handler: Handler, onDeposit?: () => void) {
    const deposits: string[] = []
    const client = ClientMppx.create({
      polyfill: false,
      fetch: serverFetch(handler),
      methods: [
        clientCharge({
          sendDeposit: async ({ request }) => {
            deposits.push(request.recipient)
            onDeposit?.()
            return `0x${String(deposits.length).padStart(64, '0')}`
          },
        }),
      ],
    })
    return { client, deposits }
  }

  test('a refunded deposit is not paid again; the payer settles on a fresh quote', async () => {
    const { handler } = await setup()
    mock.script({ outcome: 'REFUNDED' })
    const { client, deposits } = payingClient(handler)

    let response = await client.fetch(URL_)
    // mppx ≥ 0.22 stops at the invalid-challenge answer; the next request recovers.
    if (response.status !== 200) {
      const { type } = (await response.json()) as { type: string }
      expect(type).toBe('https://paymentauth.org/problems/invalid-challenge')
      response = await client.fetch(URL_)
    }

    expect(response.status).toBe(200)
    expect(deposits).toHaveLength(2)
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
        // Payer a's deposit meets a 1Click outage, so its quote stays open.
        if (letter === 'a') mock.failNextRequests(1000)
        return hash
      },
    })
    const client = ClientMppx.create({
      polyfill: false,
      fetch: serverFetch(handler),
      methods: [clientCharge()],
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

  test('a deposit interrupted by a 1Click outage is re-presented, not paid again', async () => {
    const { handler } = await setup({ settlementTimeout: 0.2, pollInterval: 20 })
    mock.script({ deadline: laterDeadline() })
    const { client, deposits } = payingClient(handler, () => mock.failNextRequests(1000))

    expect((await client.fetch(URL_)).status).toBe(503)
    mock.failNextRequests(0)
    expect((await client.fetch(URL_)).status).toBe(200)
    expect(deposits).toHaveLength(1)
  })
})
