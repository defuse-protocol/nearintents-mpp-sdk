import type * as http from 'node:http'

import {
  defaultNetworks,
  type StatusResult,
  type SwapDetails,
  type SwapStatus,
  type TokenInfo,
} from '../src/internal/OneClick.js'
import { createServer, type TestServer } from './Http.js'

const evmBlockchains = new Set(
  Object.entries(defaultNetworks)
    .filter(([network]) => network.startsWith('eip155:'))
    .map(([, blockchain]) => blockchain),
)

/** Live 1Click answers with a deadline about 3 days out, whatever deadline was requested. */
const defaultDeadlineMs = 3 * 24 * 60 * 60 * 1000

/**
 * In-process mock of the 1Click Swap API (quote / deposit-submit / status /
 * tokens) with scriptable terminal outcomes. Tests are mock-only by design —
 * never call live 1Click from the suite.
 */

/** Real-shaped token entries (mirrors live `/v0/tokens` data as of 2026-07 and 2026-11). */
export const defaultTokens: TokenInfo[] = [
  {
    assetId: 'nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near',
    decimals: 6,
    blockchain: 'arb',
    symbol: 'USDC',
    contractAddress: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
  },
  {
    assetId: 'nep141:btc.omft.near',
    decimals: 8,
    blockchain: 'btc',
    symbol: 'BTC',
  },
  {
    assetId: 'nep141:eth.omft.near',
    decimals: 18,
    blockchain: 'eth',
    symbol: 'ETH',
  },
  {
    assetId: 'nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1',
    decimals: 6,
    blockchain: 'near',
    symbol: 'USDC',
    contractAddress: '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1',
  },
  {
    assetId: 'nep141:wrap.near',
    decimals: 24,
    blockchain: 'near',
    symbol: 'wNEAR',
    contractAddress: 'wrap.near',
  },
  {
    assetId: 'nep141:itlx.intellex_xyz.near',
    decimals: 24,
    blockchain: 'near',
    symbol: 'ITLX',
    contractAddress: 'itlx.intellex_xyz.near',
  },
  {
    assetId: 'nep141:tron-d28a265909efecdcee7c5028585214ea0b96f015.omft.near',
    decimals: 6,
    blockchain: 'tron',
    symbol: 'USDT',
    contractAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  },
  {
    assetId: 'nep141:tron.omft.near',
    decimals: 6,
    blockchain: 'tron',
    symbol: 'TRX',
  },
  {
    assetId: 'nep141:aptos-88cb7619440a914fe6400149a12b443c3ac21d59.omft.near',
    decimals: 6,
    blockchain: 'aptos',
    symbol: 'USDT',
    contractAddress: '0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b',
  },
  {
    assetId:
      '1cs_v1:aptos:aptos-fa:0x261c85bc1bb5acc3ffcf769530c732d4182c3bbd84936d427125fcd4732e9879',
    decimals: 8,
    blockchain: 'aptos',
    symbol: 'ZEC',
    contractAddress: '0x261c85bc1bb5acc3ffcf769530c732d4182c3bbd84936d427125fcd4732e9879',
  },
  {
    assetId: 'nep141:aptos.omft.near',
    decimals: 8,
    blockchain: 'aptos',
    symbol: 'APT',
  },
  {
    assetId: 'nep141:starknet.omft.near',
    decimals: 18,
    blockchain: 'starknet',
    symbol: 'STRK',
  },
  {
    assetId: 'nep141:sui-c1b81ecaf27933252d31a963bc5e9458f13c18ce.omft.near',
    decimals: 6,
    blockchain: 'sui',
    symbol: 'USDC',
    contractAddress:
      '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
  },
  {
    assetId: 'nep245:v2_1.omni.hot.tg:1117_3tsdfyziyc7EJbP2aULWSKU4toBaAcN4FdTgfm5W1mC4ouR',
    decimals: 6,
    blockchain: 'ton',
    symbol: 'USDT',
    contractAddress: 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs',
  },
  {
    assetId: 'nep245:v2_1.omni.hot.tg:1117_',
    decimals: 9,
    blockchain: 'ton',
    symbol: 'GRAM',
  },
]

/** A scripted status, optionally with `swapDetails` merged last into that one response. */
export type ScriptedStatus = SwapStatus | { status: SwapStatus; swapDetails: SwapDetails }

/** Per-quote scripting knobs. Applies to the next `POST /v0/quote` (FIFO). */
export type QuoteScript = {
  depositAddress?: string
  depositMemo?: string
  amountIn?: string
  minAmountIn?: string
  /** Response deadline. @default about 3 days out, later than any requested one, as live 1Click answers. */
  deadline?: string
  timeEstimate?: number
  /** Terminal status reached after a deposit is submitted. @default 'SUCCESS' */
  outcome?: SwapStatus
  /** Overrides the whole status sequence (each GET /v0/status consumes one, sticking on the last). */
  statuses?: ScriptedStatus[]
  destinationTxHash?: string
  /**
   * SUCCESS without a swap, with the field values 1Click reported live for a
   * no-payout SUCCESS: no intent or destination hash, `amountOut: null`.
   */
  noSwap?: boolean
  /** Merged last into every status's `swapDetails`. */
  swapDetails?: SwapDetails
  /** Overrides the origin-chain tx hashes reported by /v0/status (defaults to the observed deposits). */
  originTxHashes?: string[]
  refundReason?: string
  depositedAmount?: string
}

export type QuoteState = {
  depositAddress: string
  depositMemo: string | undefined
  quoteRequest: Record<string, unknown>
  quote: Record<string, unknown>
  script: QuoteScript
  /** Remaining scripted statuses; the last entry repeats forever. */
  sequence: ScriptedStatus[]
  /** Hashes posted to /v0/deposit/submit. 1Click never lists a hash for that alone. */
  submittedTxHashes: string[]
  /** Deposits seen on the origin chain (see {@link OneClickMock.deposit}); what /v0/status lists. */
  observedTxHashes: string[]
}

export type RequestLogEntry = {
  method: string
  path: string
  searchParams: Record<string, string>
  headers: http.IncomingHttpHeaders
  body: unknown
}

export type OneClickMock = {
  url: string
  close(): void
  /** Token list served at GET /v0/tokens. */
  tokens: TokenInfo[]
  /** Queues scripting for the next quote(s), FIFO. */
  script(script: QuoteScript): void
  /**
   * A deposit lands on the origin chain: /v0/status lists its hash from now on
   * and the default status sequence advances toward the scripted outcome.
   */
  deposit(depositAddress: string, txHash: string): void
  /** Replaces the remaining status sequence for a deposit address. */
  setStatuses(depositAddress: string, statuses: ScriptedStatus[]): void
  /** Answers the next `n` requests (any endpoint) with `status`. @default 500 */
  failNextRequests(n: number, status?: number): void
  /** All requests received, for wire-level assertions. */
  requests: RequestLogEntry[]
  /** Minted quotes by deposit address, for state assertions. */
  quotes: Map<string, QuoteState>
}

export async function createOneClickMock(
  options: { tokens?: TokenInfo[] } = {},
): Promise<OneClickMock> {
  const tokens = options.tokens ?? defaultTokens
  const scripts: QuoteScript[] = []
  const quotes = new Map<string, QuoteState>()
  const requests: RequestLogEntry[] = []
  let failCount = 0
  let failStatus = 500
  let mintCounter = 0

  function buildStatusResult(state: QuoteState): StatusResult {
    const entry = state.sequence[0] ?? 'PENDING_DEPOSIT'
    if (state.sequence.length > 1) state.sequence.shift()
    const status = typeof entry === 'string' ? entry : entry.status

    const originTxHashes = state.script.originTxHashes ?? state.observedTxHashes
    const base: StatusResult = {
      status,
      updatedAt: new Date().toISOString(),
      quoteResponse: { quoteRequest: state.quoteRequest, quote: state.quote },
      swapDetails: {
        originChainTxHashes: originTxHashes.map((hash) => ({ hash })),
        destinationChainTxHashes: [],
      },
    }
    if (status === 'SUCCESS' && state.script.noSwap) {
      base.swapDetails = {
        ...base.swapDetails,
        intentHashes: [],
        nearTxHashes: [`mock-poa-mint-${state.depositAddress}`],
        amountIn: null,
        amountOut: null,
        depositedAmount: '10',
        refundedAmount: '0',
        refundFee: '10',
        refundReason: null,
      }
    } else if (status === 'SUCCESS') {
      base.swapDetails = {
        ...base.swapDetails,
        amountIn: (state.quote.minAmountIn as string) ?? undefined,
        amountOut: (state.quoteRequest.amount as string) ?? undefined,
        intentHashes: [`mock-intent-${state.depositAddress}`],
        nearTxHashes: [`mock-near-${state.depositAddress}`],
        destinationChainTxHashes: [
          { hash: state.script.destinationTxHash ?? `mock-dest-${state.depositAddress}` },
        ],
      }
    }
    if (status === 'REFUNDED' || status === 'FAILED') {
      base.swapDetails = {
        ...base.swapDetails,
        refundReason: state.script.refundReason ?? 'mock refund',
      }
    }
    if (status === 'INCOMPLETE_DEPOSIT') {
      base.swapDetails = {
        ...base.swapDetails,
        depositedAmount: state.script.depositedAmount ?? '1',
      }
    }
    if (state.script.swapDetails)
      base.swapDetails = { ...base.swapDetails, ...state.script.swapDetails }
    if (typeof entry !== 'string') base.swapDetails = { ...base.swapDetails, ...entry.swapDetails }
    return base
  }

  const server: TestServer = await createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const chunks: Buffer[] = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : undefined
      requests.push({
        method: request.method ?? '',
        path: url.pathname,
        searchParams: Object.fromEntries(url.searchParams),
        headers: request.headers,
        body,
      })

      const json = (status: number, payload: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(payload))
      }

      if (failCount > 0) {
        failCount--
        return json(failStatus, { message: 'mock error' })
      }

      if (request.method === 'GET' && url.pathname === '/v0/tokens') return json(200, tokens)

      if (request.method === 'POST' && url.pathname === '/v0/quote') {
        const quoteRequest = body as Record<string, unknown>
        if (quoteRequest?.dry === true)
          return json(400, { message: 'mock only supports wet quotes' })
        const script = scripts.shift() ?? {}
        mintCounter++
        const origin = tokens.find((token) => token.assetId === quoteRequest.originAsset)
        const depositAddress =
          script.depositAddress ??
          (origin && evmBlockchains.has(origin.blockchain)
            ? `0x${mintCounter.toString(16).padStart(40, '0')}`
            : `mock-deposit-${mintCounter}`)
        const depositMemo =
          script.depositMemo ??
          (quoteRequest.depositMode === 'MEMO' ? `memo-${mintCounter}` : undefined)

        // Deterministic pricing: 1:1 rate; amountIn adds the request's
        // slippageTolerance (bps) on top of minAmountIn, mirroring EXACT_OUTPUT.
        const amountOut = BigInt((quoteRequest.amount as string) ?? '0')
        const slippage = BigInt((quoteRequest.slippageTolerance as number) ?? 0)
        const minAmountIn = script.minAmountIn ?? amountOut.toString()
        const amountIn =
          script.amountIn ??
          ((BigInt(minAmountIn) * (10000n + slippage) + 9999n) / 10000n).toString()

        const quote = {
          depositAddress,
          ...(depositMemo !== undefined && { depositMemo }),
          amountIn,
          amountInFormatted: amountIn,
          amountInUsd: '0',
          minAmountIn,
          amountOut: amountOut.toString(),
          amountOutFormatted: amountOut.toString(),
          amountOutUsd: '0',
          minAmountOut: amountOut.toString(),
          deadline: script.deadline ?? new Date(Date.now() + defaultDeadlineMs).toISOString(),
          timeWhenInactive:
            script.deadline ?? new Date(Date.now() + defaultDeadlineMs).toISOString(),
          timeEstimate: script.timeEstimate ?? 120,
        }

        quotes.set(depositAddress, {
          depositAddress,
          depositMemo,
          quoteRequest,
          quote,
          script,
          sequence: script.statuses ? [...script.statuses] : ['PENDING_DEPOSIT'],
          submittedTxHashes: [],
          observedTxHashes: [],
        })

        return json(201, {
          correlationId: `mock-${mintCounter}`,
          timestamp: new Date().toISOString(),
          signature: `mock-signature-${mintCounter}`,
          quoteRequest,
          quote,
        })
      }

      if (request.method === 'POST' && url.pathname === '/v0/deposit/submit') {
        const { depositAddress, txHash } = (body ?? {}) as {
          depositAddress?: string
          txHash?: string
        }
        const state = depositAddress ? quotes.get(depositAddress) : undefined
        if (!state) return json(404, { message: 'Deposit address not found' })
        // Submitting a hash is only a hint: it is neither listed by /v0/status
        // nor moves the swap. Only an observed deposit does (see deposit()).
        if (txHash && !state.submittedTxHashes.includes(txHash))
          state.submittedTxHashes.push(txHash)
        return json(201, buildStatusResult({ ...state, sequence: [state.sequence[0]!] }))
      }

      if (request.method === 'GET' && url.pathname === '/v0/status') {
        const depositAddress = url.searchParams.get('depositAddress')
        const state = depositAddress ? quotes.get(depositAddress) : undefined
        if (!state) return json(404, { message: 'Deposit address not found' })
        if (state.depositMemo && url.searchParams.get('depositMemo') !== state.depositMemo)
          return json(404, { message: 'Deposit address not found' })
        return json(200, buildStatusResult(state))
      }

      return json(404, { message: `mock: no route for ${request.method} ${url.pathname}` })
    })
  })

  function stateOf(depositAddress: string): QuoteState {
    const state = quotes.get(depositAddress)
    if (!state) throw new Error(`No mock quote for deposit address "${depositAddress}".`)
    return state
  }

  return {
    url: server.url,
    close: () => server.close(),
    tokens,
    script: (script) => {
      scripts.push(script)
    },
    deposit: (depositAddress, txHash) => {
      const state = stateOf(depositAddress)
      if (!state.observedTxHashes.includes(txHash)) state.observedTxHashes.push(txHash)
      // Sequences set via script.statuses or setStatuses() are left untouched.
      const pristine = state.sequence.length === 1 && state.sequence[0] === 'PENDING_DEPOSIT'
      if (!state.script.statuses && pristine)
        state.sequence = ['KNOWN_DEPOSIT_TX', 'PROCESSING', state.script.outcome ?? 'SUCCESS']
    },
    setStatuses: (depositAddress, statuses) => {
      stateOf(depositAddress).sequence = [...statuses]
    },
    failNextRequests: (n, status = 500) => {
      failCount = n
      failStatus = status
    },
    requests,
    quotes,
  }
}
