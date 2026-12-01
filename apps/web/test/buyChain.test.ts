// Not covered here: Base itself, a real node's lag, or the multicall batching of Moi's live reader. These tests run
// the version 3 vault reads through viem's own client over a scripted node: each read decodes the vault's answer,
// a gift's state comes back named, a purchase is read back only when its mined receipt holds the vault's own
// GiftCreated and GiftBought for this payer, key and stock and the vault's record of the gift agrees, a gift is found
// by its key with eth_call alone, and no read ever asks a node for logs.
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { LAUNCH_STOCKS } from '@moi/base/stocks'
import { BASE_USDC } from '@moi/escrow/typedData'
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  erc20Abi,
  getAbiItem,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { base } from 'viem/chains'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { baseBuyChain, type BaseBuyChain, type BuyChainClient, type ReadBackExpect } from '../src/lib/buyChain.ts'
import type { BuyChainPort } from '../src/lib/buyPorts.ts'
import { currentVaultOn } from '../src/lib/vaults.ts'

const VAULT = currentVaultOn(8453)?.address as Address
const ELSEWHERE: Address = '0x7a3B6D2f5C1e8A4D9B0C6e2f1A5D8c3b7E9f4a21'
const PAYER: Address = '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c'
const KEY: Address = '0x2FbE5d18a830ABF220ccf3c4E74253Ef91496B41'
const OTHER_KEY: Address = '0x1111111111111111111111111111111111111111'
const TOKEN = LAUNCH_STOCKS[0]?.token as Address
const TX: Hex = `0x${'aa'.repeat(32)}`
const BLOCK = 40_000_000n
const GIFT_ID = 7n
const EXPECT: ReadBackExpect = { payer: PAYER, keyAddress: KEY, token: TOKEN, minStockOut: 990_000n, amountIn: 5_000_000n }
const QUICK = { tries: 2, gapMs: 1 }

type Gift = Readonly<{
  sender: Address
  token: Address
  claimKey: Address
  gateToken: Address
  amountPerSlot: bigint
  gateMin: bigint
  opensAt: bigint
  expiry: bigint
  slots: number
  claimed: number
  state: number
  note: Hex
}>

const OPEN_GIFT: Gift = { sender: PAYER, token: TOKEN, claimKey: KEY, gateToken: zeroAddress, amountPerSlot: 495_000n, gateMin: 0n, opensAt: 0n, expiry: 1_800_000_000n, slots: 2, claimed: 0, state: 1, note: '0x' }

type RpcLog = Readonly<{ address: Address; topics: readonly Hex[]; data: Hex }>

function createdLog(over: Partial<{ address: Address; sender: Address; claimKey: Address; token: Address; giftId: bigint }> = {}): RpcLog {
  const event = getAbiItem({ abi: b20GiftVaultAbi, name: 'GiftCreated' })
  const topics = encodeEventTopics({ abi: [event], eventName: 'GiftCreated', args: { giftId: over.giftId ?? GIFT_ID, token: over.token ?? TOKEN, sender: over.sender ?? PAYER } }) as Hex[]
  const data = encodeAbiParameters(
    event.inputs.filter((input) => !input.indexed),
    [over.claimKey ?? KEY, 495_000n, 2, 0n, 1_800_000_000n, zeroAddress, 0n],
  )
  return { address: over.address ?? VAULT, topics, data }
}

function boughtLog(over: Partial<{ address: Address; amountIn: bigint; received: bigint; giftId: bigint; payer: Address }> = {}): RpcLog {
  const event = getAbiItem({ abi: b20GiftVaultAbi, name: 'GiftBought' })
  const topics = encodeEventTopics({ abi: [event], eventName: 'GiftBought', args: { giftId: over.giftId ?? GIFT_ID, payer: over.payer ?? PAYER } }) as Hex[]
  const data = encodeAbiParameters(event.inputs.filter((input) => !input.indexed), [over.amountIn ?? 5_000_000n, over.received ?? 990_500n, 500n])
  return { address: over.address ?? VAULT, topics, data }
}

const NO_GIFT: Gift = { sender: zeroAddress, token: zeroAddress, claimKey: zeroAddress, gateToken: zeroAddress, amountPerSlot: 0n, gateMin: 0n, opensAt: 0n, expiry: 0n, slots: 0, claimed: 0, state: 0, note: '0x' }

// `gifts`, when given, holds the vault's gifts by id, and any other id is no gift. `keyLag` is how many times KEY
// reads as unused before it reads as used, as on a node behind.
type Node = Partial<{ logs: readonly RpcLog[]; status: Hex; gift: Gift; gifts: ReadonlyMap<bigint, Gift>; keyLag: number; noReceipt: boolean; code: Hex }>

// A Base node that knows one transaction, one gift and a few balances, answering the way a real node formats them. It
// refuses eth_getLogs with "request limit reached", as Base's public node does every time.
function clientOn(node: Node = {}): BuyChainClient & { asked: string[] } {
  const asked: string[] = []
  let keyReads = 0
  const logs = node.logs ?? [createdLog(), boughtLog()]
  const rpcLog = (log: RpcLog, index: number) => ({
    ...log,
    blockHash: `0x${'bb'.repeat(32)}`,
    blockNumber: toHex(BLOCK),
    transactionHash: TX,
    transactionIndex: '0x0',
    logIndex: toHex(index),
    removed: false,
  })
  const receipt = {
    blockHash: `0x${'bb'.repeat(32)}`,
    blockNumber: toHex(BLOCK),
    contractAddress: null,
    cumulativeGasUsed: '0x1',
    effectiveGasPrice: '0x1',
    from: PAYER,
    gasUsed: '0x1',
    logs: logs.map(rpcLog),
    logsBloom: `0x${'00'.repeat(256)}`,
    status: node.status ?? '0x1',
    to: VAULT,
    transactionHash: TX,
    transactionIndex: '0x0',
    type: '0x2',
  }
  const call = (to: string, data: Hex, block: unknown): Hex => {
    if (to.toLowerCase() === BASE_USDC.toLowerCase()) return encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 7_000_000n })
    const read = decodeFunctionData({ abi: b20GiftVaultAbi, data })
    asked.push(`${read.functionName}@${String(block)}`)
    if (read.functionName === 'nextGiftId') return encodeFunctionResult({ abi: b20GiftVaultAbi, functionName: 'nextGiftId', result: 12n })
    if (read.functionName === 'keyUsed') {
      if (read.args[0] === KEY) keyReads += 1
      return encodeFunctionResult({ abi: b20GiftVaultAbi, functionName: 'keyUsed', result: read.args[0] === KEY && keyReads > (node.keyLag ?? 0) })
    }
    if (read.functionName === 'giftSharesPerSlot') return encodeFunctionResult({ abi: b20GiftVaultAbi, functionName: 'giftSharesPerSlot', result: 2_475_000n })
    if (read.functionName === 'getGift') {
      const gift = node.gifts === undefined ? (node.gift ?? OPEN_GIFT) : (node.gifts.get(read.args[0]) ?? NO_GIFT)
      return encodeFunctionResult({ abi: b20GiftVaultAbi, functionName: 'getGift', result: gift })
    }
    throw new Error(`Unexpected read ${read.functionName}`)
  }
  const client = createPublicClient({
    chain: base,
    transport: custom(
      {
        request: async ({ method, params }: { method: string; params?: unknown }) => {
          const list = (params ?? []) as unknown[]
          if (method === 'eth_chainId') return toHex(8453)
          if (method === 'eth_blockNumber') return toHex(BLOCK + 100n)
          if (method === 'eth_getBalance') return toHex(3n * 10n ** 14n)
          if (method === 'eth_getCode') return node.code ?? '0x'
          if (method === 'eth_getTransactionReceipt') return list[0] === TX && node.noReceipt !== true ? receipt : null
          if (method === 'eth_getLogs') {
            asked.push(method)
            throw new Error('request limit reached')
          }
          if (method === 'eth_call') {
            const [request, block] = list as [{ to: string; data: Hex }, unknown]
            return call(request.to, request.data, block)
          }
          throw new Error(`Unexpected method ${method}`)
        },
      },
      { retryCount: 0 },
    ),
  })
  return Object.assign(client as unknown as BuyChainClient, { asked })
}

describe('the vault reads', () => {
  it('reads the vault, USDC and ETH through the reader it is given, with a gift\'s state named', async () => {
    const chain = baseBuyChain(VAULT, clientOn({ code: '0x6080' }), QUICK)
    expect(await chain.nextGiftId()).toBe(12n)
    expect(await chain.keyUsed(KEY)).toBe(true)
    expect(await chain.keyUsed(OTHER_KEY)).toBe(false)
    expect(await chain.getGift(GIFT_ID)).toMatchObject({ sender: PAYER, claimKey: KEY, state: 'Open', slots: 2 })
    expect(await chain.giftSharesPerSlot(GIFT_ID)).toBe(2_475_000n)
    expect(await chain.usdcBalance(PAYER)).toBe(7_000_000n)
    expect(await chain.ethBalance(PAYER)).toBe(3n * 10n ** 14n)
    expect(await chain.hasCode(PAYER)).toBe(true)
    expect(await baseBuyChain(VAULT, clientOn(), QUICK).hasCode(PAYER)).toBe(false)
  })

  it('never names a state a version 3 vault does not have', async () => {
    await expect(baseBuyChain(VAULT, clientOn({ gift: { ...OPEN_GIFT, state: 7 } }), QUICK).getGift(GIFT_ID)).rejects.toThrow(RangeError)
  })

  it('waits for a receipt', async () => {
    const chain = baseBuyChain(VAULT, clientOn(), QUICK)
    expect(await chain.waitMined(TX)).toBe('success')
    expect(await baseBuyChain(VAULT, clientOn({ status: '0x0' }), QUICK).waitMined(TX)).toBe('reverted')
    expect(await baseBuyChain(VAULT, clientOn({ noReceipt: true }), QUICK).waitMined(TX)).toBe('unknown')
  })
})

describe('readBack', () => {
  it('reads a purchase back from its receipt, with the gift read at the receipt\'s own block', async () => {
    const client = clientOn()
    expect(await baseBuyChain(VAULT, client, QUICK).readBack(TX, EXPECT)).toEqual({ giftId: GIFT_ID, received: 990_500n })
    expect(client.asked).toContain(`getGift@${toHex(BLOCK)}`)
  })

  it('readBack refuses a GiftCreated from another vault', async () => {
    const logs = [createdLog({ address: ELSEWHERE }), boughtLog()]
    expect(await baseBuyChain(VAULT, clientOn({ logs }), QUICK).readBack(TX, EXPECT)).toBe('no_gift')
    const otherKey = [createdLog({ claimKey: OTHER_KEY }), boughtLog()]
    expect(await baseBuyChain(VAULT, clientOn({ logs: otherKey }), QUICK).readBack(TX, EXPECT)).toBe('no_gift')
  })

  it('readBack refuses received below minStockOut', async () => {
    const logs = [createdLog(), boughtLog({ received: EXPECT.minStockOut - 1n })]
    expect(await baseBuyChain(VAULT, clientOn({ logs }), QUICK).readBack(TX, EXPECT)).toBe('no_purchase')
    const spentMore = [createdLog(), boughtLog({ amountIn: EXPECT.amountIn + 1n })]
    expect(await baseBuyChain(VAULT, clientOn({ logs: spentMore }), QUICK).readBack(TX, EXPECT)).toBe('no_purchase')
    const elsewhere = [createdLog(), boughtLog({ address: ELSEWHERE })]
    expect(await baseBuyChain(VAULT, clientOn({ logs: elsewhere }), QUICK).readBack(TX, EXPECT)).toBe('no_purchase')
  })

  it('readBack refuses a gift whose getGift disagrees', async () => {
    for (const gift of [
      { ...OPEN_GIFT, state: 2 },
      { ...OPEN_GIFT, claimKey: OTHER_KEY },
      { ...OPEN_GIFT, sender: OTHER_KEY },
      { ...OPEN_GIFT, amountPerSlot: 495_251n },
    ]) {
      expect(await baseBuyChain(VAULT, clientOn({ gift }), QUICK).readBack(TX, EXPECT)).toBe('gift_disagrees')
    }
  })

  it('readBack answers reverted or not_seen and never throws', async () => {
    expect(await baseBuyChain(VAULT, clientOn({ status: '0x0' }), QUICK).readBack(TX, EXPECT)).toBe('reverted')
    expect(await baseBuyChain(VAULT, clientOn({ noReceipt: true }), QUICK).readBack(TX, EXPECT)).toBe('not_seen')
  })
})

describe('giftByKey', () => {
  const ONLY_OURS = new Map<bigint, Gift>([[GIFT_ID, OPEN_GIFT]])

  it('finds a gift by its key with eth_call alone, its amount from the vault record in the same units as GiftBought', async () => {
    // Live Base gift 4: GiftBought said 1,317,833 received, and the vault keeps 658,916 for each of 2 people.
    const gifts = new Map<bigint, Gift>([
      [GIFT_ID, { ...OPEN_GIFT, amountPerSlot: 658_916n }],
      [9n, { ...OPEN_GIFT, sender: ELSEWHERE, claimKey: OTHER_KEY }],
    ])
    const client = clientOn({ gifts, logs: [createdLog(), boughtLog({ received: 1_317_833n })] })
    const chain = baseBuyChain(VAULT, client, QUICK, QUICK)
    expect(await chain.giftByKey(EXPECT, 5n)).toEqual({ giftId: GIFT_ID, received: 1_317_832n })
    // The receipt path on the same purchase answers GiftBought's own figure: the same raw units, one over the record.
    expect(await chain.readBack(TX, EXPECT)).toEqual({ giftId: GIFT_ID, received: 1_317_833n })
    expect(client.asked.filter((read) => read.startsWith('giftSharesPerSlot'))).toEqual([])
    expect(client.asked).not.toContain('eth_getLogs')
  })

  it('waits through a node behind, and answers not_seen once its window has passed', async () => {
    const behind = clientOn({ keyLag: 2, gifts: ONLY_OURS })
    expect(await baseBuyChain(VAULT, behind, QUICK, { tries: 3, gapMs: 1 }).giftByKey(EXPECT, 5n)).toEqual({ giftId: GIFT_ID, received: 990_000n })
    expect(behind.asked.filter((read) => read.startsWith('keyUsed'))).toHaveLength(3)

    const never = clientOn({ keyLag: Number.POSITIVE_INFINITY, gifts: ONLY_OURS })
    expect(await baseBuyChain(VAULT, never, QUICK, { tries: 3, gapMs: 1 }).giftByKey(EXPECT, 5n)).toBe('not_seen')
    expect(never.asked.filter((read) => read.startsWith('keyUsed'))).toHaveLength(3)
    expect(never.asked.filter((read) => read.startsWith('getGift'))).toEqual([])

    // A used key whose gift is older than the first id the run read is not this purchase's gift.
    expect(await baseBuyChain(VAULT, clientOn({ gifts: ONLY_OURS }), QUICK, QUICK).giftByKey(EXPECT, GIFT_ID + 1n)).toBe('not_seen')
  })

  it('refuses a gift by this key whose record is not open, names another stock or holds nothing', async () => {
    for (const gift of [{ ...OPEN_GIFT, state: 2 }, { ...OPEN_GIFT, token: ELSEWHERE }, { ...OPEN_GIFT, amountPerSlot: 0n }]) {
      const client = clientOn({ gifts: new Map([[GIFT_ID, gift]]) })
      expect(await baseBuyChain(VAULT, client, QUICK, QUICK).giftByKey(EXPECT, 5n)).toBe('gift_disagrees')
    }
  })

  it('no read asks a node for logs, and none is offered that could', async () => {
    expectTypeOf<BuyChainClient>().not.toHaveProperty('getLogs')
    expectTypeOf<BaseBuyChain>().not.toHaveProperty('giftTx')
    expectTypeOf<BuyChainPort>().not.toHaveProperty('giftTx')
    const client = clientOn({ code: '0x6080', gifts: ONLY_OURS })
    const chain = baseBuyChain(VAULT, client, QUICK, QUICK)
    expect(Object.keys(chain).sort()).toEqual(['ethBalance', 'getGift', 'giftByKey', 'giftSharesPerSlot', 'hasCode', 'keyUsed', 'nextGiftId', 'readBack', 'usdcBalance', 'waitMined'])
    await Promise.all([
      chain.nextGiftId(),
      chain.keyUsed(KEY),
      chain.getGift(GIFT_ID),
      chain.giftSharesPerSlot(GIFT_ID),
      chain.usdcBalance(PAYER),
      chain.ethBalance(PAYER),
      chain.hasCode(PAYER),
      chain.waitMined(TX),
      chain.readBack(TX, EXPECT),
      chain.giftByKey(EXPECT, 5n),
    ])
    expect(client.asked).not.toContain('eth_getLogs')
  })
})
