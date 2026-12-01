// Not covered here: a live BNB Chain node. The chain is a fake transport that answers each JSON-RPC call viem makes
// from in-memory state, so these tests prove what the engine reads and how it judges the answers: the new vault's
// reads, the BSC-USD balance and the Permit2 allowance, a fresh Permit2 nonce, readBack finding a gift only when
// the receipt's events and the vault's own record agree, and recovery reading a key's use at the block it is judged by.
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { BNB_USDT, PERMIT2 } from '@moi/escrow/typedData'
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  keccak256,
  numberToHex,
  parseAbi,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { bsc, mainnet, type Chain } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { bnbBuyChain, bnbLatestBlock, type BnbReadBackExpect } from '../src/lib/bnbBuyChain.ts'
import { KEY_DROP_MARGIN_SECONDS, recoverBuy } from '../src/lib/buyRecovery.ts'
import type { MakingGift } from '../src/lib/sentGifts.ts'

const VAULT = getAddress('0x550B6Daa1559D044440dCb64403047698B7fDB37')
const PAYER = getAddress('0x0376AAc07Ad725E01357B1725B5ceC61aE10473c')
const KEY = getAddress('0x2FbE5d18a830ABF220ccf3c4E74253Ef91496B41')
const OTHER = getAddress('0x1111111111111111111111111111111111111111')
const NVDAB = getAddress('0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436')
const BSC_USD = getAddress(BNB_USDT)
const E18 = 10n ** 18n
const RECEIVED = 6_600_000_000_000_000n
const TX: Hex = keccak256(toHex('purchase'))

const nonceAbi = parseAbi(['function nonceBitmap(address owner, uint256 wordPos) view returns (uint256)'])

type Gift = { sender: Address; token: Address; claimKey: Address; amountPerSlot: bigint; slots: number; state: number }
type Log = { address: Address; topics: Hex[]; data: Hex }

function fakeChain(chain: Chain = bsc) {
  const state = {
    time: 1_796_019_568n,
    // The latest block's number, as getBlock answers it.
    number: 0x100n,
    next: 8n,
    used: new Set<string>([KEY]),
    gifts: new Map<bigint, Gift>([[7n, { sender: PAYER, token: NVDAB, claimKey: KEY, amountPerSlot: RECEIVED, slots: 1, state: 1 }]]),
    usdt: 5n * E18,
    bnb: 10n ** 15n,
    permit2: 3n * E18,
    usedNonceWords: new Map<bigint, bigint>(),
    receipts: new Map<Hex, { status: 'success' | 'reverted'; logs: Log[] }>(),
    calls: [] as string[],
    // The block each keyUsed call was asked at, as the call named it.
    keyUsedAt: [] as unknown[],
    // How many getGift reads fail before one answers, as a node a few blocks behind would, and the block each named.
    getGiftFailures: 0,
    getGiftAt: [] as unknown[],
  }
  const call = ({ to, data }: { to: Address; data: Hex }, block: unknown): Hex => {
    const target = getAddress(to)
    if (target === VAULT) {
      const read = decodeFunctionData({ abi: bStockGiftVaultAbi, data })
      state.calls.push(read.functionName)
      if (read.functionName === 'nextGiftId') return encodeFunctionResult({ abi: bStockGiftVaultAbi, functionName: 'nextGiftId', result: state.next })
      if (read.functionName === 'keyUsed') {
        state.keyUsedAt.push(block)
        return encodeFunctionResult({ abi: bStockGiftVaultAbi, functionName: 'keyUsed', result: state.used.has(getAddress(read.args[0] as Address)) })
      }
      if (read.functionName === 'getGift') {
        state.getGiftAt.push(block)
        if (state.getGiftFailures > 0) {
          state.getGiftFailures -= 1
          throw new Error('header not found')
        }
        const gift = state.gifts.get(read.args[0] as bigint)
        const empty = { sender: zeroAddress, token: zeroAddress, claimKey: zeroAddress, amountPerSlot: 0n, slots: 0, state: 0 }
        const g = gift ?? empty
        return encodeFunctionResult({
          abi: bStockGiftVaultAbi,
          functionName: 'getGift',
          result: { ...g, gateToken: zeroAddress, gateMin: 0n, opensAt: 0n, expiry: state.time + 86_400n, claimed: 0, note: '0x' },
        })
      }
    }
    if (target === BSC_USD) {
      const read = decodeFunctionData({ abi: erc20Abi, data })
      state.calls.push(`${read.functionName}(${read.args.join(',')})`)
      if (read.functionName === 'balanceOf') return encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: state.usdt })
      if (read.functionName === 'allowance') return encodeFunctionResult({ abi: erc20Abi, functionName: 'allowance', result: state.permit2 })
    }
    if (target === getAddress(PERMIT2)) {
      const read = decodeFunctionData({ abi: nonceAbi, data })
      state.calls.push(`nonceBitmap(${read.args[1]})`)
      return encodeFunctionResult({ abi: nonceAbi, functionName: 'nonceBitmap', result: state.usedNonceWords.get(read.args[1]) ?? 0n })
    }
    throw new Error(`No fake for a call to ${to}.`)
  }
  const block = () => ({
    number: numberToHex(state.number),
    hash: keccak256(toHex('block')),
    parentHash: keccak256(toHex('parent')),
    timestamp: numberToHex(state.time),
    gasLimit: '0x1',
    gasUsed: '0x0',
    baseFeePerGas: '0x0',
    transactions: [],
    logsBloom: `0x${'00'.repeat(256)}`,
    miner: zeroAddress,
    nonce: '0x0000000000000000',
    difficulty: '0x0',
    extraData: '0x',
    size: '0x1',
    uncles: [],
  })
  const receipt = (hash: Hex) => {
    const found = state.receipts.get(hash)
    if (found === undefined) return null
    return {
      transactionHash: hash,
      blockHash: keccak256(toHex('block')),
      blockNumber: '0x100',
      transactionIndex: '0x0',
      from: PAYER,
      to: VAULT,
      cumulativeGasUsed: '0x1',
      gasUsed: '0x1',
      effectiveGasPrice: '0x1',
      contractAddress: null,
      logsBloom: `0x${'00'.repeat(256)}`,
      type: '0x2',
      status: found.status === 'success' ? '0x1' : '0x0',
      logs: found.logs.map((log, index) => ({ ...log, blockNumber: '0x100', transactionHash: hash, logIndex: numberToHex(index), transactionIndex: '0x0', blockHash: keccak256(toHex('block')), removed: false })),
    }
  }
  const client = createPublicClient({
    chain,
    transport: custom({
      async request({ method, params }: { method: string; params: unknown[] }) {
        if (method === 'eth_call') return call(params[0] as { to: Address; data: Hex }, params[1])
        if (method === 'eth_getBlockByNumber') return block()
        if (method === 'eth_blockNumber') return '0x100'
        if (method === 'eth_getBalance') return numberToHex(state.bnb)
        if (method === 'eth_getTransactionReceipt') return receipt(params[0] as Hex)
        if (method === 'eth_getTransactionByHash') return null
        if (method === 'eth_chainId') return numberToHex(chain.id)
        throw new Error(`No fake for ${method}.`)
      },
      // viem's own retries would hide a failing read; the reader's retry rhythm is what these tests check.
    }, { retryCount: 0 }),
  })
  return { client, state }
}

function created(over: Partial<{ emitter: Address; giftId: bigint; sender: Address; claimKey: Address; token: Address; amountPerSlot: bigint; slots: number }> = {}): Log {
  const giftId = over.giftId ?? 7n
  return {
    address: over.emitter ?? VAULT,
    topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: 'GiftCreated', args: { giftId, token: over.token ?? NVDAB, sender: over.sender ?? PAYER } }) as Hex[],
    data: encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'uint32' }, { type: 'uint64' }, { type: 'uint64' }, { type: 'address' }, { type: 'uint256' }],
      [over.claimKey ?? KEY, over.amountPerSlot ?? RECEIVED, over.slots ?? 1, 0n, 1_796_105_968n, zeroAddress, 0n],
    ),
  }
}

function boughtLog(over: Partial<{ emitter: Address; giftId: bigint; payer: Address; amountIn: bigint; received: bigint }> = {}): Log {
  return {
    address: over.emitter ?? VAULT,
    topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: 'GiftBought', args: { giftId: over.giftId ?? 7n, payer: over.payer ?? PAYER } }) as Hex[],
    data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [over.amountIn ?? E18, over.received ?? RECEIVED, 0n]),
  }
}

const EXPECT: BnbReadBackExpect = { vault: VAULT, payer: PAYER, claimKey: KEY, token: NVDAB, slots: 1, amountIn: E18, minStockOut: 6_500_000_000_000_000n }
const quick = { receiptWaitMs: 200, pollMs: 10 }

describe('bnbBuyChain', () => {
  it('reads the new vault, BSC-USD and the Permit2 allowance on the reader it is given', async () => {
    const { client, state } = fakeChain()
    const chain = bnbBuyChain(client, quick)
    expect(await chain.chainTime()).toBe(1_796_019_568n)
    expect(await chain.nextGiftId(VAULT)).toBe(8n)
    expect(await chain.keyUsed(VAULT, KEY)).toBe(true)
    expect(await chain.keyUsed(VAULT, OTHER)).toBe(false)
    expect(await chain.getGift(VAULT, 7n)).toMatchObject({ sender: PAYER, claimKey: KEY, token: NVDAB, amountPerSlot: RECEIVED, slots: 1, state: 'Open' })
    expect(await chain.getGift(VAULT, 9n)).toBeNull()
    expect(await chain.bscUsdBalance(PAYER)).toBe(5n * E18)
    expect(await chain.bnbBalance(PAYER)).toBe(10n ** 15n)
    expect(await chain.permit2Allowance(PAYER)).toBe(3n * E18)
    expect(state.calls).toContain(`allowance(${PAYER},${getAddress(PERMIT2)})`)
    expect(state.calls).toContain(`balanceOf(${PAYER})`)
  })

  it('refuses a reader on another chain', () => {
    expect(() => bnbBuyChain(fakeChain(mainnet).client)).toThrow('another chain')
  })

  it('readBack finds the gift when GiftCreated, GiftBought and getGift agree', async () => {
    const { client, state } = fakeChain()
    state.receipts.set(TX, { status: 'success', logs: [created(), boughtLog()] })
    expect(await bnbBuyChain(client, quick).readBack(TX, EXPECT)).toEqual({ kind: 'found', giftId: 7n, amountIn: E18, received: RECEIVED, perSlot: RECEIVED })
  })

  it('readBack reads the gift at the purchase block and waits out a node that is a few blocks behind', async () => {
    const { client, state } = fakeChain()
    state.receipts.set(TX, { status: 'success', logs: [created(), boughtLog()] })
    state.getGiftFailures = 3
    expect(await bnbBuyChain(client, quick).readBack(TX, EXPECT)).toEqual({ kind: 'found', giftId: 7n, amountIn: E18, received: RECEIVED, perSlot: RECEIVED })
    expect(state.getGiftAt).toEqual(['0x100', '0x100', '0x100', '0x100'])
    state.getGiftFailures = 100
    expect(await bnbBuyChain(client, quick).readBack(TX, EXPECT)).toEqual({ kind: 'unknown' })
  })

  it('readBack refuses anything that is not this gift as asked', async () => {
    const { client, state } = fakeChain()
    const chain = bnbBuyChain(client, quick)
    const cases: Log[][] = [
      [created({ emitter: OTHER }), boughtLog()],
      [created({ claimKey: OTHER }), boughtLog()],
      [created({ sender: OTHER }), boughtLog()],
      [created({ token: OTHER }), boughtLog()],
      [created(), boughtLog({ emitter: OTHER })],
      [created(), boughtLog({ giftId: 6n })],
      [created(), boughtLog({ amountIn: E18 + 1n })],
      [created(), boughtLog({ received: EXPECT.minStockOut - 1n })],
      [created({ amountPerSlot: RECEIVED + 1n }), boughtLog()],
      [created(), created(), boughtLog()],
      [boughtLog()],
    ]
    for (const logs of cases) {
      state.receipts.set(TX, { status: 'success', logs })
      expect(await chain.readBack(TX, EXPECT)).toEqual({ kind: 'not_found' })
    }
    state.receipts.set(TX, { status: 'success', logs: [created(), boughtLog()] })
    state.gifts.set(7n, { sender: PAYER, token: NVDAB, claimKey: KEY, amountPerSlot: RECEIVED, slots: 1, state: 2 })
    expect(await chain.readBack(TX, EXPECT)).toEqual({ kind: 'not_found' })
    state.gifts.set(7n, { sender: OTHER, token: NVDAB, claimKey: KEY, amountPerSlot: RECEIVED, slots: 1, state: 1 })
    expect(await chain.readBack(TX, EXPECT)).toEqual({ kind: 'not_found' })
  })

  it('readBack calls a reverted purchase reverted, and one never seen unknown', async () => {
    const { client, state } = fakeChain()
    const chain = bnbBuyChain(client, quick)
    state.receipts.set(TX, { status: 'reverted', logs: [] })
    expect(await chain.readBack(TX, EXPECT)).toEqual({ kind: 'reverted' })
    expect(await chain.mined(TX)).toEqual({ status: 'reverted' })
    const unseen = keccak256(toHex('never'))
    expect(await chain.readBack(unseen, EXPECT)).toEqual({ kind: 'unknown' })
    expect(await chain.mined(unseen)).toEqual({ status: 'unknown' })
  })

  it('a fresh Permit2 nonce skips one Permit2 marks used', async () => {
    const { client, state } = fakeChain()
    const tries = [(5n << 8n) | 3n, (5n << 8n) | 4n]
    state.usedNonceWords.set(5n, 1n << 3n)
    const chain = bnbBuyChain(client, { ...quick, random: () => tries.shift() ?? 0n })
    expect(await chain.freshPermit2Nonce(PAYER)).toBe((5n << 8n) | 4n)
    state.usedNonceWords.set(0n, (1n << 256n) - 1n)
    await expect(bnbBuyChain(client, { ...quick, random: () => 9n }).freshPermit2Nonce(PAYER)).rejects.toThrow('already used')
  })

  it('hands buyRecovery the new vault\'s gifts by sender and key, and its key read at the block it is judged by', async () => {
    const { client, state } = fakeChain()
    const making: MakingGift = {
      chainId: 56,
      vault: VAULT,
      sender: PAYER,
      claimKey: `0x${'c1'.repeat(32)}`,
      firstId: '1',
      stock: NVDAB,
      ticker: 'NVDAB',
      name: 'NVIDIA',
      usdcIn: '1000000',
      people: 1,
      expiry: '1796105968',
      note: '0x',
      madeAt: 1_796_019_568,
      stage: 'started',
      stoppedAt: null,
      landsBefore: 1_796_019_868,
      batch: true,
    }
    const reads = bnbBuyChain(client, quick).recovery
    expect(await reads.giftAt(VAULT, 7n)).toEqual({ sender: PAYER, claimKey: KEY })
    expect(await reads.giftAt(VAULT, 9n)).toBeNull()
    // This key was never used on the fake vault. At landsBefore plus the margin it is still waited on; one second
    // later its time to land has passed, judged by the time of the very block its use was read at.
    const landsBefore = BigInt(making.landsBefore ?? 0)
    state.time = landsBefore + KEY_DROP_MARGIN_SECONDS
    state.number = 0x200n
    const edge = await bnbLatestBlock(client)
    expect(edge).toEqual({ number: 0x200n, timestamp: landsBefore + KEY_DROP_MARGIN_SECONDS })
    expect(await recoverBuy(making, reads, edge)).toEqual({ kind: 'waiting' })
    state.time = landsBefore + KEY_DROP_MARGIN_SECONDS + 1n
    state.number = 0x201n
    const past = await bnbLatestBlock(client)
    expect(past).toEqual({ number: 0x201n, timestamp: landsBefore + KEY_DROP_MARGIN_SECONDS + 1n })
    expect(await recoverBuy(making, reads, past)).toEqual({ kind: 'drop' })
    expect(state.keyUsedAt).toEqual(['0x200', '0x201'])
  })
})
