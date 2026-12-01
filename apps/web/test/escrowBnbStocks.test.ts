// Not covered here: BNB Chain and Binance's API themselves. A fake node answers the vault's listedTokens and each
// token's own reads, and a fake API answers the RWA price, so this proves the list is the vault's and which stocks are
// offered, not today's prices; a separate live check, not part of this suite, reads the deployed /api/bnb/stocks.
import { getAddress, type Address } from 'viem'
import { describe, expect, it, vi } from 'vitest'
import { BSTOCKS } from '@moi/bnb/escrow/value'
import type { Web3Api } from '@moi/bnb/web3api'
import { loadBnbEscrowRecord } from '@moi/escrow/records'
import type { BnbReadDeps } from '../src/server/escrow/bnbDeps.ts'
import { handleBnbStocks } from '../src/server/escrow/bnbRead.ts'
import type { RouteContext } from '../src/server/escrow/frame.ts'

vi.mock('server-only', () => ({}))

const RECORD = loadBnbEscrowRecord()
const LISTED = RECORD.tokens.map((token) => getAddress(token))
const SYMBOL = new Map(BSTOCKS.map((stock) => [stock.token, stock.symbol]))

function deps(): BnbReadDeps {
  const client = {
    chain: { id: 56 },
    getChainId: async () => 56,
    readContract: async ({ address, functionName }: { address: Address; functionName: string }) => {
      if (functionName === 'listedTokens') return LISTED
      if (functionName === 'decimals') return 18
      if (functionName === 'symbol') return SYMBOL.get(getAddress(address)) ?? 'UNKNOWN'
      if (functionName === 'name') return `${SYMBOL.get(getAddress(address)) ?? 'UNKNOWN'} bStock`
      if (functionName === 'uiMultiplier') return 10n ** 18n
      throw new Error(`unexpected ${functionName}`)
    },
  }
  const api = {
    get: async (path: string) => (path.endsWith('/rwa/price') ? LISTED.map((token) => ({ binanceChainId: '56', tokenContractAddress: token, tokenPrice: '151.25' })) : []),
    post: async () => {
      throw new Error('no posts here')
    },
  }
  return { vault: RECORD.address, client: client as unknown as BnbReadDeps['client'], api: api as unknown as Web3Api }
}

const context = { request: new Request('https://moi.example/api/bnb/stocks'), meta: { headers: new Headers(), clientIp: '203.0.113.7' } } as RouteContext

describe('the BNB stock list', () => {
  it('stocks marks only the seven offered', async () => {
    const reply = (await handleBnbStocks(deps(), context, () => 1_796_019_600_000)) as { kind: string; stocks: Array<{ address: Address; symbol: string; priceUsd: string | null; offeredForPurchase: boolean }> }
    expect(reply.kind).toBe('stocks')
    expect(reply.stocks.map((stock) => stock.address)).toEqual(LISTED)
    expect(reply.stocks.every((stock) => stock.priceUsd === '151.25')).toBe(true)
    const offered = reply.stocks.filter((stock) => stock.offeredForPurchase).map((stock) => stock.symbol)
    expect(offered).toEqual(['AAPLB', 'NVDAB', 'TSLAB', 'MSFTB', 'AMZNB', 'GOOGLB', 'METAB'])
    expect(reply.stocks.filter((stock) => !stock.offeredForPurchase).map((stock) => stock.symbol)).toEqual(['SPYB', 'QQQB'])
  })
})
