import { Challenge, Credential, Errors } from 'mppx'
import { describe, expect, test, vi } from 'vitest'

import {
  arbitrumSource,
  arbitrumUsdcRequest,
  btcRequest,
  makeChallenge,
  makeCredentialHeader,
  secretKey,
} from '../../test/vectors.js'
import type * as Types from '../Types.js'
import { charge, resume } from './Charge.js'

const HASH = '0x9bcff372aee89b648c922b850573b22387c31d693079f5e37cd255814e2d615a'

/**
 * A cap for every asset these tests pay with: a self-paying client is not
 * built without one. It is above 2^256, so the refusals under test come from
 * the checks they name, not from the cap.
 */
const anyAmount = (10n ** 80n).toString()
const policy = {
  maxAmountIn: {
    [arbitrumUsdcRequest.currency]: anyAmount,
    [btcRequest.currency]: anyAmount,
    'eip155:1/slip44:60': anyAmount,
    'eip155:42161/erc20:%30xaf88d065e77c8cc2239327c5edb3a432268e5831': anyAmount,
    'eip155:42161/erc721:0xaf88d065e77c8cC2239327C5EDb3A432268e5831': anyAmount,
    'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e58310': anyAmount,
  },
}

function createCredential(
  method: ReturnType<typeof charge>,
  challenge: ReturnType<typeof makeChallenge>,
  context?: { hash?: string; walletClient?: charge.EvmWalletClient },
) {
  return method.createCredential({ challenge, context } as never)
}

type SentTransaction = {
  to: string
  value?: bigint | undefined
  data?: string | undefined
}

function fakeWallet(
  options: {
    chainId?: number
    address?: string
    revert?: boolean
    waitError?: Error
    minedHash?: string
  } = {},
): {
  wallet: charge.EvmWalletClient
  sent: SentTransaction[]
} {
  const sent: SentTransaction[] = []
  const wallet: charge.EvmWalletClient = {
    account: { address: options.address ?? '0x2527D02599Ba641c19FEa793cD0F9a6e8457C317' },
    chain: { id: options.chainId ?? 42161 },
    async sendTransaction(args) {
      sent.push({ to: args.to, value: args.value, data: args.data })
      return HASH
    },
    async waitForTransactionReceipt() {
      if (options.waitError) throw options.waitError
      return {
        status: options.revert ? 'reverted' : 'success',
        ...(options.minedHash && { transactionHash: options.minedHash }),
      }
    },
  }
  return { wallet, sent }
}

describe('createCredential with context.hash (bring-your-own-broadcast)', () => {
  test('produces a spec-conformant push-mode credential', async () => {
    const method = charge({ source: 'did:pkh:eip155:42161:0xPayer' })
    const challenge = makeChallenge(arbitrumUsdcRequest)
    const header = await createCredential(method, challenge, { hash: HASH })

    const credential = Credential.deserialize<Types.HashPayload>(header)
    expect(credential.payload).toEqual({ type: 'hash', hash: HASH })
    expect(credential.source).toBe('did:pkh:eip155:42161:0xPayer')
    expect(credential.challenge).toEqual(challenge)
    expect(Challenge.verify(credential.challenge, { secretKey })).toBe(true)
  })

  test('refuses to pay past expires (spec §Expiry MUST)', async () => {
    const method = charge()
    const challenge = makeChallenge(arbitrumUsdcRequest, {
      expires: new Date(Date.now() - 1000).toISOString(),
    })
    await expect(createCredential(method, challenge, { hash: HASH })).rejects.toThrow(/expired/i)
  })

  test('refuses to broadcast after the deposit deadline; a deposit already sent is still presented', async () => {
    const request = {
      ...arbitrumUsdcRequest,
      methodDetails: {
        ...arbitrumUsdcRequest.methodDetails,
        depositDeadline: new Date(Date.now() - 1000).toISOString(),
      },
    }
    // A re-issued challenge: `expires` is fresh, the deadline 1Click enforces is not.
    const challenge = makeChallenge(request)
    const sendDeposit = vi.fn(async () => HASH)
    await expect(createCredential(charge({ sendDeposit, policy }), challenge)).rejects.toThrow(
      /expired/i,
    )
    expect(sendDeposit).not.toHaveBeenCalled()

    const header = await createCredential(charge(), challenge, { hash: HASH })
    expect(Credential.deserialize<Types.HashPayload>(header).payload.hash).toBe(HASH)
  })

  test('throws when no payment path is configured', async () => {
    const method = charge()
    const challenge = makeChallenge(arbitrumUsdcRequest)
    await expect(createCredential(method, challenge)).rejects.toThrow(/no way to pay/)
  })
})

describe('payment policy (client safety surface)', () => {
  const challenge = () => makeChallenge(arbitrumUsdcRequest)

  test('allowedOriginNetworks / allowedCurrencies allowlists', async () => {
    await expect(
      createCredential(charge({ policy: { allowedOriginNetworks: ['eip155:1'] } }), challenge(), {
        hash: HASH,
      }),
    ).rejects.toThrow(/origin network/)

    await expect(
      createCredential(
        charge({ policy: { allowedCurrencies: ['near:mainnet/nep141:wrap.near'] } }),
        challenge(),
        { hash: HASH },
      ),
    ).rejects.toThrow(/currency/)

    // Case-insensitive EVM comparison admits the lowercase form.
    const ok = charge({
      policy: {
        allowedOriginNetworks: ['eip155:42161'],
        allowedCurrencies: ['eip155:42161/erc20:0xaf88d065e77c8cc2239327c5edb3a432268e5831'],
      },
    })
    await expect(createCredential(ok, challenge(), { hash: HASH })).resolves.toBeDefined()
  })

  test('maxAmountIn caps by asset, and doubles as an allowlist', async () => {
    const capped = charge({
      policy: { maxAmountIn: { [arbitrumUsdcRequest.currency]: '1000000' } },
    })
    // Challenge asks 1005000 > 1000000 cap.
    await expect(createCredential(capped, challenge(), { hash: HASH })).rejects.toThrow(/cap/)

    const roomy = charge({
      policy: { maxAmountIn: { [arbitrumUsdcRequest.currency]: '2000000' } },
    })
    await expect(createCredential(roomy, challenge(), { hash: HASH })).resolves.toBeDefined()

    const unlisted = charge({
      policy: { maxAmountIn: { 'near:mainnet/nep141:wrap.near': '1' } },
    })
    await expect(createCredential(unlisted, challenge(), { hash: HASH })).rejects.toThrow(
      /no maxAmountIn entry/,
    )
  })

  test('expectedDestination pins the merchant leg', async () => {
    const wrongRecipient = charge({
      policy: { expectedDestination: { destinationRecipient: 'other.near' } },
    })
    await expect(createCredential(wrongRecipient, challenge(), { hash: HASH })).rejects.toThrow(
      /destination recipient/,
    )

    const pinned = charge({
      policy: {
        expectedDestination: {
          destinationAsset: arbitrumUsdcRequest.methodDetails.destinationAsset,
          destinationRecipient: 'merchant.near',
          amountOut: '1000000',
        },
      },
    })
    await expect(createCredential(pinned, challenge(), { hash: HASH })).resolves.toBeDefined()
  })

  test('expectedRefundTo pins refunds for bring-your-own broadcast paths', async () => {
    const payerControlled = charge({
      policy: { expectedRefundTo: arbitrumUsdcRequest.methodDetails.refundTo.toLowerCase() },
    })
    await expect(
      createCredential(payerControlled, challenge(), { hash: HASH }),
    ).resolves.toBeDefined()

    const wrongRefund = charge({
      policy: { expectedRefundTo: '0x1111111111111111111111111111111111111111' },
    })
    await expect(createCredential(wrongRefund, challenge(), { hash: HASH })).rejects.toThrow(
      /refund address/,
    )
  })

  test('canHandleChallenge reflects method identity and policy', () => {
    const method = charge({ policy: { allowedOriginNetworks: ['eip155:42161'] } })
    expect(method.canHandleChallenge?.({ challenge: makeChallenge(arbitrumUsdcRequest) })).toBe(
      true,
    )

    const other = charge({ policy: { allowedOriginNetworks: ['eip155:1'] } })
    expect(other.canHandleChallenge?.({ challenge: makeChallenge(arbitrumUsdcRequest) })).toBe(
      false,
    )

    const foreign = { ...makeChallenge(arbitrumUsdcRequest), method: 'tempo' }
    expect(method.canHandleChallenge?.({ challenge: foreign as never })).toBe(false)
  })
})

describe('a client that pays by itself needs a spend cap (spec §Amount and Asset Verification)', () => {
  const capped = { maxAmountIn: { [arbitrumUsdcRequest.currency]: '2000000' } }
  const hashOf = (header: string) => Credential.deserialize<Types.HashPayload>(header).payload.hash

  test('it is not built with a wallet or sendDeposit and no policy.maxAmountIn', () => {
    const { wallet } = fakeWallet()
    const sendDeposit = async () => HASH
    expect(() => charge({ walletClient: wallet })).toThrow(/policy\.maxAmountIn/)
    expect(() => charge({ sendDeposit })).toThrow(/policy\.maxAmountIn/)
    // Other policy fields do not bound what a server can ask for.
    expect(() =>
      charge({ walletClient: wallet, policy: { allowedOriginNetworks: ['eip155:42161'] } }),
    ).toThrow(/policy\.maxAmountIn/)

    expect(() => charge({ walletClient: wallet, policy: capped })).not.toThrow()
    expect(() => charge({ sendDeposit, policy: capped })).not.toThrow()
    // A client that only presents hashes the caller paid needs none.
    expect(() => charge()).not.toThrow()
  })

  test('a wallet passed per request is not paid from without a cap either', async () => {
    const { wallet, sent } = fakeWallet()
    const challenge = makeChallenge(arbitrumUsdcRequest)
    await expect(createCredential(charge(), challenge, { walletClient: wallet })).rejects.toThrow(
      /maxAmountIn/,
    )
    expect(sent).toHaveLength(0)

    // With a cap it pays, and a hash the caller supplies is presented with or without one.
    await createCredential(charge({ policy: capped }), challenge, { walletClient: wallet })
    expect(sent).toHaveLength(1)
    expect(hashOf(await createCredential(charge(), challenge, { hash: HASH }))).toBe(HASH)
  })
})

describe('built-in EVM deposit broadcast', () => {
  test('erc20 origin: transfer(recipient, amountIn) calldata to the token contract', async () => {
    const { wallet, sent } = fakeWallet()
    const method = charge({ walletClient: wallet, policy })
    const header = await createCredential(method, makeChallenge(arbitrumUsdcRequest))

    expect(sent).toHaveLength(1)
    expect(sent[0]!.to.toLowerCase()).toBe('0xaf88d065e77c8cc2239327c5edb3a432268e5831')
    expect(sent[0]!.value).toBeUndefined()
    // transfer(0x76b4…730E8, 1005000): selector + padded address + padded amount (0xf55c8).
    expect(sent[0]!.data).toBe(
      '0xa9059cbb' +
        '00000000000000000000000076b4c56085ed136a8744d52be956396624a730e8' +
        '00000000000000000000000000000000000000000000000000000000000f55c8',
    )

    const credential = Credential.deserialize<Types.HashPayload>(header)
    expect(credential.payload.hash).toBe(HASH)
    // source derived from the wallet as did:pkh with the CAIP-2 origin.
    expect(credential.source).toBe(
      'did:pkh:eip155:42161:0x2527D02599Ba641c19FEa793cD0F9a6e8457C317',
    )
  })

  test('erc20 origin: a percent-encoded token reference is paid to the decoded contract', async () => {
    const { wallet, sent } = fakeWallet()
    const method = charge({ walletClient: wallet, policy })
    await createCredential(
      method,
      makeChallenge({
        ...arbitrumUsdcRequest,
        currency: 'eip155:42161/erc20:%30xaf88d065e77c8cc2239327c5edb3a432268e5831',
      }),
    )
    expect(sent[0]!.to).toBe('0xaf88d065e77c8cc2239327c5edb3a432268e5831')
  })

  test('native (slip44) origin: value transfer to the deposit address', async () => {
    const { wallet, sent } = fakeWallet({ chainId: 1 })
    const method = charge({ walletClient: wallet, policy })
    const request: Types.ChargeRequest = {
      amount: '5000000000000000',
      currency: 'eip155:1/slip44:60',
      recipient: '0x76b4c56085ED136a8744D52bE956396624a730E8',
      methodDetails: {
        ...arbitrumUsdcRequest.methodDetails,
        originNetwork: 'eip155:1',
        minAmountIn: '5000000000000000',
      },
    }
    await createCredential(method, makeChallenge(request))

    expect(sent).toHaveLength(1)
    expect(sent[0]!.to).toBe('0x76b4c56085ED136a8744D52bE956396624a730E8')
    expect(sent[0]!.value).toBe(5000000000000000n)
    expect(sent[0]!.data).toBeUndefined()
  })

  test('refuses chain mismatch, memo-bearing deposits, non-EVM origins, and reverted deposits', async () => {
    const method = charge({ walletClient: fakeWallet({ chainId: 1 }).wallet, policy })
    await expect(createCredential(method, makeChallenge(arbitrumUsdcRequest))).rejects.toThrow(
      /chain 1/,
    )

    const memoRequest: Types.ChargeRequest = {
      ...arbitrumUsdcRequest,
      methodDetails: { ...arbitrumUsdcRequest.methodDetails, depositMemo: 'memo-1' },
    }
    const arbWallet = charge({ walletClient: fakeWallet().wallet, policy })
    await expect(createCredential(arbWallet, makeChallenge(memoRequest))).rejects.toThrow(/memo/)

    const { btcRequest } = await import('../../test/vectors.js')
    await expect(createCredential(arbWallet, makeChallenge(btcRequest))).rejects.toThrow(
      /eip155 origins/,
    )

    const reverting = charge({ walletClient: fakeWallet({ revert: true }).wallet, policy })
    await expect(createCredential(reverting, makeChallenge(arbitrumUsdcRequest))).rejects.toThrow(
      /reverted/,
    )
  })

  test.each([
    ['a recipient of 0x plus 128 hex characters', { recipient: `0x${'ab'.repeat(64)}` }],
    ['a 39-hex-digit recipient', { recipient: `0x${'a'.repeat(39)}` }],
    [
      'an erc721 asset',
      { currency: 'eip155:42161/erc721:0xaf88d065e77c8cC2239327C5EDb3A432268e5831' },
    ],
    [
      'a 41-hex-digit token address',
      { currency: 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e58310' },
    ],
    ['an amount of 2^256', { amount: (2n ** 256n).toString() }],
  ] as const)('refuses %s without sending anything', async (_, override) => {
    const { wallet, sent } = fakeWallet()
    const method = charge({ walletClient: wallet, policy })
    await expect(
      createCredential(method, makeChallenge({ ...arbitrumUsdcRequest, ...override })),
    ).rejects.toThrow(/nearintents-mpp-sdk/)
    expect(sent).toHaveLength(0)
  })
})

describe('sendDeposit callback (bring-your-own-chain)', () => {
  test('receives the verified request and its hash is presented', async () => {
    let seen: Types.ChargeRequest | undefined
    const method = charge({
      policy,
      sendDeposit: async ({ request }) => {
        seen = request
        return 'btc-txid-abc'
      },
    })
    const { btcRequest } = await import('../../test/vectors.js')
    const header = await createCredential(method, makeChallenge(btcRequest))

    expect(seen?.recipient).toBe(btcRequest.recipient)
    expect(Credential.deserialize<Types.HashPayload>(header).payload.hash).toBe('btc-txid-abc')
  })
})

describe('each deposit address is paid at most once', () => {
  const hashOf = (header: string) => Credential.deserialize<Types.HashPayload>(header).payload.hash

  test('a later challenge for a paid address re-presents its hash', async () => {
    const { wallet, sent } = fakeWallet()
    const method = charge({ walletClient: wallet, policy })
    const first = await createCredential(method, makeChallenge(arbitrumUsdcRequest))
    const second = await createCredential(method, makeChallenge(arbitrumUsdcRequest))

    expect(sent).toHaveLength(1)
    expect(hashOf(second)).toBe(hashOf(first))
  })

  test('concurrent challenges for one address share a single deposit', async () => {
    const { wallet, sent } = fakeWallet()
    const method = charge({ walletClient: wallet, policy })
    await Promise.all([
      createCredential(method, makeChallenge(arbitrumUsdcRequest)),
      createCredential(method, makeChallenge(arbitrumUsdcRequest)),
    ])
    expect(sent).toHaveLength(1)
  })

  test('another memo is another deposit, and a failed deposit stays payable', async () => {
    let calls = 0
    const method = charge({
      policy,
      sendDeposit: async ({ request }) => {
        calls++
        if (calls === 1) throw new Error('broadcast failed')
        return `txid-${request.methodDetails.depositMemo}`
      },
    })
    const withMemo = (depositMemo: string) =>
      makeChallenge({ ...btcRequest, methodDetails: { ...btcRequest.methodDetails, depositMemo } })

    await expect(createCredential(method, withMemo('a'))).rejects.toThrow(/broadcast failed/)
    expect(hashOf(await createCredential(method, withMemo('a')))).toBe('txid-a')
    expect(hashOf(await createCredential(method, withMemo('b')))).toBe('txid-b')
    expect(hashOf(await createCredential(method, withMemo('a')))).toBe('txid-a')
    expect(calls).toBe(3)
  })

  test('payers sharing one instance each pay their own deposit', async () => {
    const a = fakeWallet({ address: '0x000000000000000000000000000000000000000A' })
    const b = fakeWallet({ address: '0x000000000000000000000000000000000000000B' })
    const method = charge({ policy })
    await createCredential(method, makeChallenge(arbitrumUsdcRequest), { walletClient: a.wallet })
    await createCredential(method, makeChallenge(arbitrumUsdcRequest), { walletClient: b.wallet })
    expect(a.sent).toHaveLength(1)
    expect(b.sent).toHaveLength(1)

    // Without an account address the payer is unknown, so nothing is remembered.
    const anonymous = fakeWallet()
    const untracked = charge({ walletClient: { ...anonymous.wallet, account: undefined }, policy })
    await createCredential(untracked, makeChallenge(arbitrumUsdcRequest))
    await createCredential(untracked, makeChallenge(arbitrumUsdcRequest))
    expect(anonymous.sent).toHaveLength(2)
  })

  test('a sent deposit whose confirmation fails is presented again; a reverted one is paid again', async () => {
    const unconfirmed = fakeWallet({ waitError: new Error('timed out') })
    const method = charge({ walletClient: unconfirmed.wallet, policy })
    // mppx's own error for "sent, outcome unknown": its spending limits keep counting the deposit.
    const failure = await createCredential(method, makeChallenge(arbitrumUsdcRequest)).catch(
      (error) => error,
    )
    expect(failure).toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
    expect(failure).toMatchObject({ transactionHash: HASH })
    expect(hashOf(await createCredential(method, makeChallenge(arbitrumUsdcRequest)))).toBe(HASH)
    expect(unconfirmed.sent).toHaveLength(1)

    const reverting = fakeWallet({ revert: true })
    const retried = charge({ walletClient: reverting.wallet, policy })
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(createCredential(retried, makeChallenge(arbitrumUsdcRequest))).rejects.toThrow(
        /reverted/,
      )
    expect(reverting.sent).toHaveLength(2)
  })

  // README: the way out for a `sendDeposit` whose deposit was sent but that
  // would rather fail the request than present an unconfirmed hash.
  test('a sendDeposit that rejects with BroadcastOutcomeUnknownError keeps its hash for that address', async () => {
    let sends = 0
    const method = charge({
      policy,
      sendDeposit: async () => {
        sends++
        throw new Errors.BroadcastOutcomeUnknownError({
          cause: new Error('confirmation timed out'),
          // mppx types the hash for EVM chains: a Bitcoin txid needs the cast.
          transactionHash: 'btc-txid-abc' as `0x${string}`,
        })
      },
    })

    await expect(createCredential(method, makeChallenge(btcRequest))).rejects.toBeInstanceOf(
      Errors.BroadcastOutcomeUnknownError,
    )
    // Trying again on the same 402 presents the deposit instead of paying twice.
    expect(hashOf(await createCredential(method, makeChallenge(btcRequest)))).toBe('btc-txid-abc')
    expect(sends).toBe(1)
  })

  test('the hash of the mined transaction is presented after a wallet speed-up', async () => {
    const minedHash = '0x1111111111111111111111111111111111111111111111111111111111111111'
    const method = charge({ walletClient: fakeWallet({ minedHash }).wallet, policy })
    expect(hashOf(await createCredential(method, makeChallenge(arbitrumUsdcRequest)))).toBe(
      minedHash,
    )
  })

  test('a deposit is forgotten 24 hours after the latest expires of a challenge for it', async () => {
    vi.useFakeTimers()
    try {
      const day = 24 * 60 * 60 * 1000
      const expiresIn = 10 * 60 * 1000 // makeChallenge's default window
      const { wallet, sent } = fakeWallet()
      const method = charge({ walletClient: wallet, policy })
      await createCredential(method, makeChallenge(arbitrumUsdcRequest))

      // Just before the first challenge's expires + 24 h: still remembered, and refreshed.
      vi.advanceTimersByTime(expiresIn + day - 1000)
      await createCredential(method, makeChallenge(arbitrumUsdcRequest))
      expect(sent).toHaveLength(1)

      // Past the refreshed limit: forgotten, so the address is paid again.
      vi.advanceTimersByTime(expiresIn + day + 1000)
      await createCredential(method, makeChallenge(arbitrumUsdcRequest))
      expect(sent).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('resume(): a paid request is sent again while the server answers 5xx', () => {
  const URL_ = 'https://api.example.com/resource'
  const paid = { headers: { authorization: 'Payment abc' } }

  /** A fetch that answers with `responses` in order, recording what it was sent. */
  function scripted(...responses: Response[]) {
    const sent: (string | null)[] = []
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Request(input, init).headers.get('authorization'))
      return responses.shift() ?? new Response('ok')
    }) as typeof globalThis.fetch
    return { fetch, sent }
  }

  test('the same credential is presented until the answer is not a 5xx', async () => {
    const { fetch, sent } = scripted(
      new Response(null, { status: 504 }),
      new Response(null, { status: 503 }),
    )
    const response = await resume(fetch, { delayMs: 1 })(URL_, paid)
    expect(response.status).toBe(200)
    expect(sent).toEqual(['Payment abc', 'Payment abc', 'Payment abc'])
  })

  test('a 402 is an answer, not something to wait out', async () => {
    const { fetch, sent } = scripted(new Response(null, { status: 402 }))
    expect((await resume(fetch, { delayMs: 1 })(URL_, paid)).status).toBe(402)
    expect(sent).toHaveLength(1)
  })

  test('it gives up after `attempts` and returns the last answer', async () => {
    const responses = [1, 2, 3, 4].map(() => new Response(null, { status: 503 }))
    const { fetch, sent } = scripted(...responses)
    expect((await resume(fetch, { attempts: 3, delayMs: 1 })(URL_, paid)).status).toBe(503)
    expect(sent).toHaveLength(3)
  })

  describe('how long it keeps presenting', () => {
    /** A credential whose deposit can settle for four more minutes: deadline in 60 s, estimate 120 s, a minute of slack. */
    const settling = (depositDeadline = new Date(Date.now() + 60_000).toISOString()) => ({
      headers: {
        authorization: makeCredentialHeader(
          makeChallenge({
            ...arbitrumUsdcRequest,
            methodDetails: {
              ...arbitrumUsdcRequest.methodDetails,
              depositDeadline,
            },
          }),
          { hash: HASH },
        ),
      },
    })
    const HOUR = 3_600_000

    /** Runs resume() against a server that always answers `status`, on fake timers. */
    async function against(status: number, init: RequestInit, options?: resume.Options) {
      const state = { sent: 0, done: false }
      const fetch = (async () => {
        state.sent++
        return new Response(null, { status })
      }) as typeof globalThis.fetch
      void resume(fetch, options)(URL_, init).then(() => {
        state.done = true
      })
      return state
    }

    test('by default, for as long as the deposit can still settle', async () => {
      vi.useFakeTimers()
      try {
        const state = await against(503, settling())
        await vi.advanceTimersByTimeAsync(230_000)
        expect(state.done).toBe(false)
        expect(state.sent).toBeGreaterThan(40) // one attempt every 5 seconds
        await vi.advanceTimersByTimeAsync(20_000)
        expect(state.done).toBe(true)
      } finally {
        vi.useRealTimers()
      }
    })

    test('a plain 500 gets the 10 attempts only, even while the deposit can still settle', async () => {
      vi.useFakeTimers()
      try {
        const state = await against(500, settling())
        await vi.advanceTimersByTimeAsync(120_000)
        expect(state).toEqual({ sent: 10, done: true })
      } finally {
        vi.useRealTimers()
      }
    })

    test('a deadline the server sets cannot outlast the ceiling the client sets', async () => {
      vi.useFakeTimers()
      try {
        const state = await against(503, settling('2099-01-01T00:00:00.000Z'), {
          maxDurationMs: 100_000,
        })
        await vi.advanceTimersByTimeAsync(90_000)
        expect(state.done).toBe(false)
        await vi.advanceTimersByTimeAsync(20_000)
        expect(state.done).toBe(true)
      } finally {
        vi.useRealTimers()
      }
    })

    test('that ceiling is 4 hours by default', async () => {
      vi.useFakeTimers()
      try {
        const state = await against(503, settling('2099-01-01T00:00:00.000Z'))
        await vi.advanceTimersByTimeAsync(4 * HOUR - 60_000)
        expect(state.done).toBe(false)
        await vi.advanceTimersByTimeAsync(120_000)
        expect(state.done).toBe(true)
      } finally {
        vi.useRealTimers()
      }
    })

    test('10 attempts for a credential that names no deposit deadline', async () => {
      vi.useFakeTimers()
      try {
        const state = await against(503, paid)
        await vi.advanceTimersByTimeAsync(120_000)
        expect(state).toEqual({ sent: 10, done: true })
      } finally {
        vi.useRealTimers()
      }
    })

    test('an explicit `attempts` is a hard cap, whatever the deadline', async () => {
      vi.useFakeTimers()
      try {
        const state = await against(503, settling(), { attempts: 3 })
        await vi.advanceTimersByTimeAsync(120_000)
        expect(state).toEqual({ sent: 3, done: true })
      } finally {
        vi.useRealTimers()
      }
    })
  })

  test('a request without a Payment credential is sent once', async () => {
    const { fetch, sent } = scripted(new Response(null, { status: 503 }))
    expect((await resume(fetch, { delayMs: 1 })(URL_)).status).toBe(503)
    expect(
      (await resume(fetch, { delayMs: 1 })(URL_, { headers: { authorization: 'Bearer x' } }))
        .status,
    ).toBe(200)
    expect(sent).toHaveLength(2)
  })

  test('a credential on a Request object or in Payment-Authorization counts', async () => {
    const first = scripted(new Response(null, { status: 503 }))
    await resume(first.fetch, { delayMs: 1 })(new Request(URL_, paid))
    expect(first.sent).toHaveLength(2)

    const second = scripted(new Response(null, { status: 503 }))
    await resume(second.fetch, { delayMs: 1 })(URL_, {
      headers: { 'payment-authorization': 'Payment abc' },
    })
    expect(second.sent).toHaveLength(2)
  })

  test('aborting the request ends the wait at once', async () => {
    const { fetch, sent } = scripted(new Response(null, { status: 503 }))
    const controller = new AbortController()
    const pending = resume(fetch, { delayMs: 60_000 })(URL_, {
      ...paid,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(new Error('caller gave up')), 10)
    await expect(pending).rejects.toThrow('caller gave up')
    expect(sent).toHaveLength(1)
  })

  test('Retry-After is capped by maxDelayMs', async () => {
    vi.useFakeTimers()
    try {
      const { fetch, sent } = scripted(
        new Response(null, { status: 503, headers: { 'retry-after': '3600' } }),
      )
      const pending = resume(fetch, { maxDelayMs: 50 })(URL_, paid)
      await vi.advanceTimersByTimeAsync(60)
      expect(sent).toHaveLength(2)
      expect((await pending).status).toBe(200)
    } finally {
      vi.useRealTimers()
    }
  })

  test('it waits as long as Retry-After asks', async () => {
    vi.useFakeTimers()
    try {
      const { fetch, sent } = scripted(
        new Response(null, { status: 503, headers: { 'retry-after': '7' } }),
      )
      const pending = resume(fetch, { delayMs: 1 })(URL_, paid)
      await vi.advanceTimersByTimeAsync(6_900)
      expect(sent).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(200)
      expect(sent).toHaveLength(2)
      expect((await pending).status).toBe(200)
    } finally {
      vi.useRealTimers()
    }
  })
})

// A credential presented after `expires` is answered payment-expired with a
// challenge for the same deposit address. resume() presents the same hash on
// that challenge, below mppx's fetch loop.
describe('resume(): a challenge re-issued after payment-expired is followed', () => {
  const URL_ = 'https://api.example.com/resource'
  const past = () => new Date(Date.now() - 1_000).toISOString()
  const later = (ms: number) => new Date(Date.now() + ms).toISOString()

  /** The credential of a deposit that was made in time, for a challenge that has since expired. */
  const lateCredential = () =>
    makeCredentialHeader(makeChallenge(arbitrumUsdcRequest, { expires: past() }), {
      hash: HASH,
      source: arbitrumSource,
    })

  /** A 402 with a problem of `type` that offers `challenge`. */
  function problem(challenge: ReturnType<typeof makeChallenge>, type = 'payment-expired') {
    return new Response(
      JSON.stringify({ type: `https://paymentauth.org/problems/${type}`, status: 402 }),
      {
        status: 402,
        headers: {
          'content-type': 'application/problem+json',
          'www-authenticate': Challenge.serialize(challenge),
        },
      },
    )
  }

  /** A fetch that answers with `responses` in order (then 200), recording the credentials it was sent. */
  function scripted(header: string, ...responses: (() => Response)[]) {
    const sent: (string | null)[] = []
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Request(input, init).headers.get(header))
      return responses.shift()?.() ?? new Response('ok')
    }) as typeof globalThis.fetch
    return { fetch, sent }
  }

  test('the same hash and source are presented on the challenge for the same deposit address', async () => {
    const reissued = makeChallenge(arbitrumUsdcRequest, { expires: later(300_000) })
    const { fetch, sent } = scripted('authorization', () => problem(reissued))

    const response = await resume(fetch, { delayMs: 1 })(URL_, {
      headers: { authorization: lateCredential() },
    })

    expect(response.status).toBe(200)
    expect(sent).toHaveLength(2)
    const followed = Credential.deserialize<Types.HashPayload>(sent[1] ?? '')
    expect(followed.challenge.id).toBe(reissued.id)
    expect(followed.payload).toEqual({ type: 'hash', hash: HASH })
    expect(followed.source).toBe(arbitrumSource)
  })

  test('a credential sent in Payment-Authorization is followed in that header', async () => {
    const reissued = makeChallenge(arbitrumUsdcRequest, { expires: later(300_000) })
    const { fetch, sent } = scripted('payment-authorization', () => problem(reissued))

    const response = await resume(fetch, { delayMs: 1 })(URL_, {
      headers: { 'payment-authorization': lateCredential() },
    })

    expect(response.status).toBe(200)
    expect(Credential.deserialize(sent[1] ?? '').challenge.id).toBe(reissued.id)
  })

  test('nothing else is followed: the 402 is returned as it came', async () => {
    const withDetails = (methodDetails: Partial<Types.MethodDetails>) => ({
      ...arbitrumUsdcRequest,
      methodDetails: { ...arbitrumUsdcRequest.methodDetails, ...methodDetails },
    })
    const answers: Record<string, () => Response> = {
      'another deposit address': () =>
        problem(
          makeChallenge({
            ...arbitrumUsdcRequest,
            recipient: '0x000000000000000000000000000000000000dEaD',
          }),
        ),
      'another memo': () => problem(makeChallenge(withDetails({ depositMemo: 'other' }))),
      'a challenge that has itself expired': () =>
        problem(makeChallenge(arbitrumUsdcRequest, { expires: past() })),
      'another problem': () =>
        problem(
          makeChallenge(arbitrumUsdcRequest, { expires: later(300_000) }),
          'verification-failed',
        ),
      'no challenge at all': () =>
        new Response(JSON.stringify({ type: 'https://paymentauth.org/problems/payment-expired' }), {
          status: 402,
          headers: { 'content-type': 'application/problem+json' },
        }),
    }
    for (const [name, answer] of Object.entries(answers)) {
      const { fetch, sent } = scripted('authorization', answer)
      const response = await resume(fetch, { delayMs: 1 })(URL_, {
        headers: { authorization: lateCredential() },
      })
      expect(response.status, name).toBe(402)
      expect(sent, name).toHaveLength(1)
      // The caller can still read the answer.
      expect(((await response.json()) as { type: string }).type, name).toContain('/problems/')
    }
  })

  // Presenting again is safe for a hash. For another method's payload, such as
  // a signed transaction, sending it on a new challenge could pay twice.
  test('a credential of another method, or one that is not a hash, is left alone', async () => {
    const expired = makeChallenge(arbitrumUsdcRequest, { expires: past() })
    const reissued = makeChallenge(arbitrumUsdcRequest, { expires: later(300_000) })
    const cases = {
      'another method': {
        sent: Credential.from({
          challenge: { ...expired, method: 'other' },
          payload: { type: 'hash', hash: HASH },
        }),
        offered: { ...reissued, method: 'other' },
      },
      'another payload': {
        sent: Credential.from({ challenge: expired, payload: { type: 'transaction' } }),
        offered: reissued,
      },
    }
    for (const [name, { sent: credential, offered }] of Object.entries(cases)) {
      const { fetch, sent } = scripted('authorization', () => problem(offered as never))
      const response = await resume(fetch, { delayMs: 1 })(URL_, {
        headers: { authorization: Credential.serialize(credential as never) },
      })
      expect(response.status, name).toBe(402)
      expect(sent, name).toHaveLength(1)
    }
  })

  test('a server that answers payment-expired every time is followed ten times at most', async () => {
    // Every answer re-issues the deposit under a new `expires`, as a server stuck in a loop would.
    let issued = 0
    const forever = () =>
      problem(makeChallenge(arbitrumUsdcRequest, { expires: later(300_000 + issued++) }))
    const always = (header: string) => {
      const sent: (string | null)[] = []
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Request(input, init).headers.get(header))
        return forever()
      }) as typeof globalThis.fetch
      return { fetch, sent }
    }

    const unbounded = always('authorization')
    const response = await resume(unbounded.fetch, { delayMs: 1 })(URL_, {
      headers: { authorization: lateCredential() },
    })
    expect(response.status).toBe(402)
    expect(unbounded.sent).toHaveLength(11)

    // `attempts` stays a hard cap on everything that is sent.
    const capped = always('authorization')
    await resume(capped.fetch, { attempts: 3, delayMs: 1 })(URL_, {
      headers: { authorization: lateCredential() },
    })
    expect(capped.sent).toHaveLength(3)
  })
})
