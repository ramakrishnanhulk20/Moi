// Not covered here: a real archive node, real GiftBought logs and the Chainlink feeds answering. A fake EIP-1193
// node answers nextGiftId per block and serves logs built with the vault's own ABI, so this proves the value rule,
// the creation-block search, the log checks and the price-source map; a separate live run, not part of this suite,
// reads the seven feeds.
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  numberToHex,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { bsc } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { LAUNCH_STOCKS } from '@moi/base/stocks'
import type { EscrowGift } from '@moi/escrow/adapter'
import { capsDecision, DROP_CAP_USD8, PERSONAL_GIFT_CAP_USD8 } from '@moi/escrow/gate'
import { loadBnbEscrowRecord } from '@moi/escrow/records'
import { currentVault, vaultsOn } from '@moi/escrow/registry'
import { bStockGiftVaultAbi } from '../src/escrow/abi.ts'
import {
  BSTOCKS,
  bnbValueAtCreation,
  bStockByToken,
  FEED_CHAIN_ID,
  giftCreationBlock,
  offeredForPurchase,
  priceSourceFor,
  purchaseValue,
} from '../src/escrow/value.ts'

const VAULT = currentVault(56)?.address as Address
const OLD_VAULT = vaultsOn(56).find((vault) => vault.generation === 'v1-bnb')?.address as Address
const DEPLOY = 136_219_175n
const LATEST = 136_556_660n
const SENDER = getAddress('0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266')
const CLAIM_KEY = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c8')
const NVDAB = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const SPYB = getAddress('0x7138b48df7d98d7e3cc221bfe7192d0a178182d8')
const ZERO = '0x0000000000000000000000000000000000000000' as const
const DOLLAR = 10n ** 18n
const USD8 = 100_000_000n

const TX_A = `0x${'aa'.repeat(32)}` as Hex
const TX_B = `0x${'bb'.repeat(32)}` as Hex

type RawLog = { address: Address; blockNumber: bigint; transactionHash: Hex; topics: Hex[]; data: Hex }

function createdLog(giftId: bigint, block: bigint, more: Partial<{ slots: number; claimKey: Address; sender: Address; emitter: Address; tx: Hex }> = {}): RawLog {
  const topics = encodeEventTopics({
    abi: bStockGiftVaultAbi,
    eventName: 'GiftCreated',
    args: { giftId, token: NVDAB, sender: more.sender ?? SENDER },
  }) as Hex[]
  const data = encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }, { type: 'uint32' }, { type: 'uint64' }, { type: 'uint64' }, { type: 'address' }, { type: 'uint256' }],
    [more.claimKey ?? CLAIM_KEY, 1_000n, more.slots ?? 1, 1_796_000_000n, 1_797_000_000n, ZERO, 0n],
  )
  return { address: more.emitter ?? VAULT, blockNumber: block, transactionHash: more.tx ?? TX_A, topics, data }
}

function boughtLog(giftId: bigint, block: bigint, amountIn: bigint, more: Partial<{ payer: Address; emitter: Address; tx: Hex }> = {}): RawLog {
  const topics = encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: 'GiftBought', args: { giftId, payer: more.payer ?? SENDER } }) as Hex[]
  const data = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [amountIn, 2_000n, 1n])
  return { address: more.emitter ?? VAULT, blockNumber: block, transactionHash: more.tx ?? TX_A, topics, data }
}

/** An archive node for the vault: gift ids below `nextIdAt(block)` exist at that block; logs are served by range. */
function historyNode(nextIdAt: (block: bigint) => bigint, logs: RawLog[] = []) {
  const reads: bigint[] = []
  let logQueries = 0
  let failNext = 0
  const transport = custom(
    {
      async request({ method, params }: { method: string; params?: unknown }) {
        if (failNext > 0) {
          failNext -= 1
          throw new Error('node is down')
        }
        if (method === 'eth_chainId') return numberToHex(56)
        if (method === 'eth_blockNumber') return numberToHex(LATEST)
        if (method === 'eth_call') {
          const [tx, tag] = params as [{ to: string; data: Hex }, Hex]
          if (getAddress(tx.to) !== VAULT) throw new Error(`unexpected call to ${tx.to}`)
          const { functionName } = decodeFunctionData({ abi: bStockGiftVaultAbi, data: tx.data })
          if (functionName !== 'nextGiftId') throw new Error(`unexpected ${functionName}`)
          const block = BigInt(tag)
          reads.push(block)
          return encodeFunctionResult({ abi: bStockGiftVaultAbi, functionName: 'nextGiftId', result: nextIdAt(block) })
        }
        if (method === 'eth_getLogs') {
          logQueries += 1
          const [filter] = params as [{ address: string; fromBlock: Hex; toBlock: Hex }]
          const [from, to] = [BigInt(filter.fromBlock), BigInt(filter.toBlock)]
          return logs
            .filter((log) => getAddress(log.address) === getAddress(filter.address) && log.blockNumber >= from && log.blockNumber <= to)
            .map((log, i) => ({
              address: log.address.toLowerCase(),
              blockHash: `0x${'cc'.repeat(32)}`,
              blockNumber: numberToHex(log.blockNumber),
              data: log.data,
              logIndex: numberToHex(i),
              transactionHash: log.transactionHash,
              transactionIndex: '0x0',
              topics: log.topics,
              removed: false,
            }))
        }
        throw new Error(`unexpected ${method}`)
      },
    },
    { retryCount: 0 },
  )
  return {
    client: createPublicClient({ chain: bsc, transport }) as PublicClient,
    reads,
    logQueries: () => logQueries,
    failOnce: () => {
      failNext = 1
    },
  }
}

function giftOf(more: Partial<EscrowGift> = {}): EscrowGift {
  return {
    sender: SENDER,
    token: NVDAB,
    claimKey: CLAIM_KEY,
    gateToken: ZERO,
    amountPerSlot: 1_000n,
    gateMin: 0n,
    opensAt: 1_796_000_000n,
    expiry: 1_797_000_000n,
    slots: 1,
    claimed: 0,
    state: 'Open',
    note: '0x',
    ...more,
  }
}

const ref = (giftId: bigint) => ({ chainId: 56, vault: VAULT, giftId })
const createdAt = (giftId: bigint, block: bigint) => (at: bigint) => (at >= block ? giftId + 1n : giftId)

describe('purchaseValue (V3-C47, Q5)', () => {
  it('is the BSC-USD spent, in dollars with 8 decimals, for the gift and one slot', () => {
    expect(purchaseValue(25n * DOLLAR, 1)).toEqual({ kind: 'priced', perSlotUsd8: 25n * USD8, totalUsd8: 25n * USD8 })
    expect(purchaseValue(1_000n * DOLLAR, 500)).toEqual({ kind: 'priced', perSlotUsd8: 2n * USD8, totalUsd8: 1_000n * USD8 })
  })

  it('rounds down, dividing each figure once from the raw amount', () => {
    expect(purchaseValue(DOLLAR - 1n, 1)).toEqual({ kind: 'priced', perSlotUsd8: USD8 - 1n, totalUsd8: USD8 - 1n })
    expect(purchaseValue(DOLLAR, 3)).toEqual({ kind: 'priced', perSlotUsd8: 33_333_333n, totalUsd8: USD8 })
    expect(purchaseValue(0n, 2)).toEqual({ kind: 'priced', perSlotUsd8: 0n, totalUsd8: 0n })
  })

  it('refuses an amount below zero and a slot count the vault never stores', () => {
    expect(() => purchaseValue(-1n, 1)).toThrow(RangeError)
    for (const slots of [0, 501, 1.5, Number.NaN]) expect(() => purchaseValue(DOLLAR, slots)).toThrow(RangeError)
  })

  it('feeds the shared caps: $105 personal and $1,050 drop pass at the limit, the smallest step over refuses, gas needs $0.50 a slot', () => {
    const atCap = 105n * DOLLAR
    expect(purchaseValue(atCap, 1)).toMatchObject({ totalUsd8: PERSONAL_GIFT_CAP_USD8 })
    expect(capsDecision(1, purchaseValue(atCap, 1))).toEqual({ allowed: true, sponsorGas: true })
    expect(capsDecision(1, purchaseValue(atCap + 10n ** 10n, 1))).toEqual({ allowed: false, reason: 'over_personal_cap' })
    expect(capsDecision(500, purchaseValue(1_050n * DOLLAR, 500))).toEqual({ allowed: true, sponsorGas: true })
    expect(purchaseValue(1_050n * DOLLAR, 500)).toMatchObject({ totalUsd8: DROP_CAP_USD8 })
    expect(capsDecision(2, purchaseValue(DOLLAR - 2n, 2))).toEqual({ allowed: true, sponsorGas: false })
    expect(capsDecision(2, purchaseValue(DOLLAR, 2))).toEqual({ allowed: true, sponsorGas: true })
  })
})

describe('the price-source map (V3-C22, V3-C84)', () => {
  const PINNED: Record<string, Address> = {
    AAPLB: '0x787f13dEa48Db0897CbCDD985de77809D837F988',
    NVDAB: '0x04689a41629776563E6822F76f2e57D148d28513',
    TSLAB: '0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4',
    MSFTB: '0xeB10A6c9aa7E537aEd766C08c35Dae35B321b18c',
    AMZNB: '0x06A8E4b3aBB3B7543d8396FB2B763d22820cB295',
    GOOGLB: '0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2',
    METAB: '0x6526aE6797A76123638b863AeE4dD27Ba4E4b27D',
  }

  it('prices the seven with the Chainlink feeds Base pins, read on Base mainnet, each with a source note', () => {
    for (const stock of BSTOCKS.filter((s) => s.price !== null)) {
      expect([stock.symbol, stock.price?.feed]).toEqual([stock.symbol, PINNED[stock.symbol]])
      expect(stock.price?.chainId).toBe(FEED_CHAIN_ID)
      expect(stock.price?.feed).toBe(LAUNCH_STOCKS.find((s) => s.ticker === stock.price?.ticker)?.feed)
      expect(stock.price?.note).toContain('chains/base/core/src/stocks.ts')
      expect(`${stock.price?.ticker}B`).toBe(stock.symbol)
    }
    expect(Object.keys(PINNED).sort()).toEqual(BSTOCKS.filter((s) => s.price !== null).map((s) => s.symbol).sort())
    expect(FEED_CHAIN_ID).toBe(8453)
  })

  it('has no source for SPYB and QQQB, so neither is ever offered for purchase', () => {
    for (const symbol of ['SPYB', 'QQQB']) {
      const stock = BSTOCKS.find((s) => s.symbol === symbol)
      expect(stock?.price).toBeNull()
      expect(priceSourceFor(stock?.token)).toBeNull()
      expect(offeredForPurchase(stock?.token)).toBe(false)
    }
    expect(offeredForPurchase(NVDAB)).toBe(true)
  })

  it('offers nothing for a token off the list, a non-address or a wrong checksum, and finds a lowercase address', () => {
    for (const junk of [SENDER, '0x1234', 42, undefined, NVDAB.replace('Fca', 'fca')]) {
      expect(priceSourceFor(junk)).toBeNull()
      expect(offeredForPurchase(junk)).toBe(false)
    }
    expect(bStockByToken(NVDAB.toLowerCase())?.symbol).toBe('NVDAB')
    expect(bStockByToken(SPYB)?.symbol).toBe('SPYB')
  })

  it('names exactly the nine tokens the v3 deploy record lists', () => {
    const recorded = loadBnbEscrowRecord().tokens.map((token) => getAddress(token)).sort()
    expect(BSTOCKS.map((s) => s.token).sort()).toEqual(recorded)
    expect(new Set(BSTOCKS.map((s) => s.symbol)).size).toBe(9)
  })
})

describe('giftCreationBlock', () => {
  it('finds the first block where the gift exists, reading only inside the range', async () => {
    const node = historyNode(createdAt(5n, 136_400_123n))
    expect(await giftCreationBlock(node.client, VAULT, 5n, DEPLOY)).toBe(136_400_123n)
    expect(node.reads.every((block) => block >= DEPLOY && block <= LATEST)).toBe(true)
    expect(node.reads.length).toBeLessThanOrEqual(22)
  })

  it('answers the start block when the gift was made in it, and throws for a gift not made yet or id 0', async () => {
    expect(await giftCreationBlock(historyNode(createdAt(1n, DEPLOY)).client, VAULT, 1n, DEPLOY)).toBe(DEPLOY)
    await expect(giftCreationBlock(historyNode(() => 3n).client, VAULT, 7n, DEPLOY)).rejects.toThrow(/does not exist/)
    await expect(giftCreationBlock(historyNode(() => 3n).client, VAULT, 0n, DEPLOY)).rejects.toThrow(RangeError)
    await expect(giftCreationBlock(historyNode(() => 3n).client, VAULT, 1n, LATEST + 1n)).rejects.toThrow(RangeError)
  })
})

describe('bnbValueAtCreation', () => {
  const BLOCK = 136_500_000n

  it('prices a bought gift from GiftBought.amountIn at its creation block', async () => {
    const node = historyNode(createdAt(9n, BLOCK), [createdLog(9n, BLOCK, { slots: 4 }), boughtLog(9n, BLOCK, 40n * DOLLAR)])
    const value = bnbValueAtCreation({ history: node.client, vault: VAULT })
    expect(await value(giftOf({ slots: 4 }), ref(9n))).toEqual({ kind: 'priced', perSlotUsd8: 10n * USD8, totalUsd8: 40n * USD8 })
  })

  it('refuses a createGift gift, which has no GiftBought, so it gets no sponsored gas and no approval', async () => {
    const node = historyNode(createdAt(9n, BLOCK), [createdLog(9n, BLOCK), boughtLog(8n, BLOCK, 5n * DOLLAR, { tx: TX_B })])
    const value = bnbValueAtCreation({ history: node.client, vault: VAULT })
    const reading = await value(giftOf(), ref(9n))
    expect(reading).toEqual({ kind: 'refuse', detail: 'created_without_purchase', permanent: true })
    expect(capsDecision(1, reading)).toEqual({ allowed: false, reason: 'malformed_value' })
  })

  it('ignores a lookalike GiftBought another contract emitted', async () => {
    const node = historyNode(createdAt(9n, BLOCK), [createdLog(9n, BLOCK), boughtLog(9n, BLOCK, 5n * DOLLAR, { emitter: OLD_VAULT })])
    expect(await bnbValueAtCreation({ history: node.client, vault: VAULT })(giftOf(), ref(9n))).toEqual({
      kind: 'refuse',
      detail: 'created_without_purchase',
      permanent: true,
    })
  })

  it('throws when the purchase is in another transaction, names another payer, or the gift differs from the record', async () => {
    const otherTx = historyNode(createdAt(9n, BLOCK), [createdLog(9n, BLOCK), boughtLog(9n, BLOCK, DOLLAR, { tx: TX_B })])
    await expect(bnbValueAtCreation({ history: otherTx.client, vault: VAULT })(giftOf(), ref(9n))).rejects.toThrow(/not in the transaction/)
    const otherPayer = historyNode(createdAt(9n, BLOCK), [createdLog(9n, BLOCK), boughtLog(9n, BLOCK, DOLLAR, { payer: CLAIM_KEY })])
    await expect(bnbValueAtCreation({ history: otherPayer.client, vault: VAULT })(giftOf(), ref(9n))).rejects.toThrow(/another payer/)
    const logs = [createdLog(9n, BLOCK), boughtLog(9n, BLOCK, DOLLAR)]
    for (const handed of [giftOf({ claimKey: SENDER }), giftOf({ slots: 2 }), giftOf({ sender: CLAIM_KEY }), giftOf({ token: SPYB })]) {
      const node = historyNode(createdAt(9n, BLOCK), logs)
      await expect(bnbValueAtCreation({ history: node.client, vault: VAULT })(handed, ref(9n))).rejects.toThrow(/does not match/)
    }
    const twice = historyNode(createdAt(9n, BLOCK), [createdLog(9n, BLOCK), createdLog(9n, BLOCK, { tx: TX_B })])
    await expect(bnbValueAtCreation({ history: twice.client, vault: VAULT })(giftOf(), ref(9n))).rejects.toThrow(/No single GiftCreated/)
  })

  it('refuses a reference to another chain or vault without a request, and is made only for the v3 vault', async () => {
    const node = historyNode(() => 1n)
    const value = bnbValueAtCreation({ history: node.client, vault: VAULT })
    for (const other of [{ ...ref(9n), chainId: 8453 }, { ...ref(9n), vault: OLD_VAULT }, { ...ref(9n), vault: SENDER }]) {
      expect(await value(giftOf(), other)).toEqual({ kind: 'refuse', detail: 'not_this_vault', permanent: true })
    }
    expect(node.reads).toEqual([])
    expect(() => bnbValueAtCreation({ history: node.client, vault: OLD_VAULT })).toThrow(/version 3 BNB vault/)
  })

  it('remembers a reading, runs one search for claims that arrive together, and never remembers a failure', async () => {
    const node = historyNode(createdAt(9n, BLOCK), [createdLog(9n, BLOCK), boughtLog(9n, BLOCK, 3n * DOLLAR)])
    const value = bnbValueAtCreation({ history: node.client, vault: VAULT })
    node.failOnce()
    await expect(value(giftOf(), ref(9n))).rejects.toThrow()
    const together = await Promise.all([value(giftOf(), ref(9n)), value(giftOf(), ref(9n)), value(giftOf(), ref(9n))])
    for (const reading of together) expect(reading).toEqual({ kind: 'priced', perSlotUsd8: 3n * USD8, totalUsd8: 3n * USD8 })
    expect(node.logQueries()).toBe(1)
    const reads = node.reads.length
    expect(await value(giftOf(), ref(9n))).toEqual(together[0])
    expect([node.reads.length, node.logQueries()]).toEqual([reads, 1])
  })
})
