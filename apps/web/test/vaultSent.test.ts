// Not covered here: a real Base or BNB Chain node, a wallet, Moi's servers, or the Sent page's screens. The chain is
// a stand-in node that answers JSON-RPC with each vault's own ABI doing the encoding, so these tests prove this
// site's logic for gifts in the version 3 vaults beside the first ones: that gifts are read vault by vault, every
// gift of one vault at one block, that a reading only ever ends a gift of its own vault, which ways back a gift has
// and who pays for each, the calls each way sends, and the words each row says. Whether the vaults honour those
// calls is the vaults' own tests; whether Moi's server agrees a gift is sponsored is the decline route's.
import { giftVaultAbi as firstBaseAbi } from '@moi/base/abi/giftVault'
import { carriesBuilderCode, withBuilderCode } from '@moi/base/builderCode'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { SPONSOR_GAS_FLOOR_USD8 as BASE_SPONSOR_FLOOR_USD8 } from '@moi/base/value'
import { giftVaultAbi as firstBnbAbi } from '@moi/bnb/generated/giftVaultAbi'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { SPONSOR_GAS_FLOOR_USD8 } from '@moi/escrow/gate'
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  isAddressEqual,
  multicall3Abi,
  numberToHex,
  parseAbi,
  type Abi,
  type Address,
  type Hex,
} from 'viem'
import { base, bsc } from 'viem/chains'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { listSent, sealEnded, sentGiftKey, type SentGift } from '../src/lib/sentGifts.ts'
import {
  endedAccordingTo,
  groupSentByVault,
  mergeSentSources,
  readingFor,
  readSentVault,
  readSentVaults,
  readVaultSentGifts,
  sentFinals,
  sentVaultKey,
  type ChainReading,
  type SentVaultGroup,
} from '../src/lib/sentRead.ts'
import {
  BASE_SENT_WORDS,
  giftLabel,
  keeperLine,
  TAKE_BACK_WORDS,
  takeBackAsk,
  VAULT_SENT_WORDS,
  VAULT_TAKE_BACK_WORDS,
  vaultBackRevertWords,
  vaultSentChip,
  vaultWayNote,
  whoPaysLine,
} from '../src/lib/sentWords.ts'
import {
  closeCall,
  refundCall,
  slotSponsored,
  SPONSOR_FLOOR_MICRO_USD,
  takeBackCall,
  VAULT_WAYS,
  vaultFinalOf,
  vaultTakeBackWays,
  type VaultWayContext,
} from '../src/lib/takeBack.ts'
import type { VaultChainId, VaultGiftSnapshot, VaultReader } from '../src/lib/vaultGiftRead.ts'
import { currentVaultOn, firstVaultOn, type VaultRecord } from '../src/lib/vaults.ts'

function addressOf(vault: VaultRecord | null): Address {
  if (vault === null) throw new Error('The vault list is missing a vault these tests read.')
  return vault.address
}

const BASE_FIRST = addressOf(firstVaultOn(8453))
const BASE_V3 = addressOf(currentVaultOn(8453))
const BNB_FIRST = addressOf(firstVaultOn(56))
const BNB_V3 = addressOf(currentVaultOn(56))
const SENDER = getAddress('0x96e854abddc5c618ca843956d1303017b586ab75')
const OTHER = getAddress('0x1111111111111111111111111111111111111111')
const STOCK = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const CLAIM_KEY = getAddress('0x35b1ba3b702f9986cf4b7c471aa1d528409db1a4')
const ZERO = '0x0000000000000000000000000000000000000000'
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11'
const KEY_A: Hex = `0x${'a1'.repeat(32)}`
const KEY_B: Hex = `0x${'b2'.repeat(32)}`
const BLOCK = 40_000_000n
const NOW = 1_800_000_000n
const EXPIRY = NOW + 86_400n
const ONE = 10n ** 18n
const TOKEN_ABI = [...erc20Abi, ...parseAbi(['function uiMultiplier() view returns (uint256)'])]

const sent = (patch: Partial<SentGift> = {}): SentGift => ({
  chainId: 8453,
  giftId: '41',
  sender: SENDER,
  claimKey: KEY_A,
  ticker: 'NVDA',
  name: 'NVIDIA',
  usdcIn: '25000000',
  people: 1,
  madeAt: 1_800_000_000,
  final: null,
  ...patch,
})

type RawGift = {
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
}

const rawGift = (patch: Partial<RawGift> = {}): RawGift => ({
  sender: SENDER,
  token: STOCK,
  claimKey: CLAIM_KEY,
  gateToken: ZERO,
  amountPerSlot: 2n * ONE,
  gateMin: 0n,
  opensAt: 0n,
  expiry: EXPIRY,
  slots: 1,
  claimed: 0,
  state: 1,
  note: '0x',
  ...patch,
})

const NO_GIFT = rawGift({ sender: ZERO, token: ZERO, claimKey: ZERO, amountPerSlot: 0n, expiry: 0n, state: 0 })

type Reply = { success: boolean; returnData: Hex }
const failed: Reply = { success: false, returnData: '0x' }

/** A node serving version 3 vault `vault` on `chainId`, with `gifts` by id ('revert' for a read that fails). */
function v3Node(chainId: VaultChainId, vault: Address, gifts: ReadonlyMap<bigint, RawGift | 'revert'>, silent = false) {
  const abi: Abi = chainId === 8453 ? b20GiftVaultAbi : bStockGiftVaultAbi
  const blocks: string[] = []
  const methods: string[] = []
  const ok = (target: Abi, functionName: string, result: unknown): Reply => ({ success: true, returnData: encodeFunctionResult({ abi: target, functionName, result } as never) })
  const answer = (to: Address, data: Hex): Reply => {
    if (isAddressEqual(to, vault)) {
      const { functionName, args } = decodeFunctionData({ abi, data })
      const id = (args as readonly unknown[] | undefined)?.[0]
      const gift = typeof id === 'bigint' ? (gifts.get(id) ?? NO_GIFT) : undefined
      if (gift === 'revert') return failed
      if (functionName === 'getGift' && gift !== undefined) return ok(abi, functionName, gift)
      if (functionName === 'slotsLeft' && gift !== undefined) return ok(abi, functionName, gift.state === 1 ? gift.slots - gift.claimed : 0)
      if (functionName === 'approverStopped') return ok(abi, functionName, false)
      if (functionName === 'approvalEpoch') return ok(abi, functionName, 0n)
      if (functionName === 'giftSharesPerSlot') return ok(abi, functionName, 3n * 10n ** 16n)
      return failed
    }
    if (isAddressEqual(to, STOCK)) {
      const { functionName } = decodeFunctionData({ abi: TOKEN_ABI, data })
      const results: Record<string, unknown> = { name: 'NVIDIA', symbol: 'NVDA', decimals: 18, uiMultiplier: ONE }
      return functionName in results ? ok(TOKEN_ABI, functionName, results[functionName]) : failed
    }
    return failed
  }
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    methods.push(method)
    if (silent) throw new Error('no node')
    const list = (params ?? []) as unknown[]
    if (method === 'eth_getBlockByNumber') return blockJson()
    if (method === 'eth_call') {
      const { to, data } = list[0] as { to: Address; data: Hex }
      blocks.push(String(list[1]))
      if (!isAddressEqual(to, MULTICALL3)) throw new Error('This node only answers multicalls.')
      const calls = decodeFunctionData({ abi: multicall3Abi, data }).args[0] as readonly { target: Address; callData: Hex }[]
      return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: calls.map((call) => answer(call.target, call.callData)) })
    }
    throw new Error(`The stand-in node does not answer ${method}.`)
  }
  const reader = createPublicClient({ chain: chainId === 8453 ? base : bsc, transport: custom({ request }) }) as unknown as VaultReader
  return { reader, blocks, methods }
}

function blockJson() {
  return {
    number: numberToHex(BLOCK),
    timestamp: numberToHex(NOW),
    hash: `0x${'11'.repeat(32)}`,
    parentHash: `0x${'22'.repeat(32)}`,
    nonce: '0x0000000000000000',
    sha3Uncles: `0x${'33'.repeat(32)}`,
    logsBloom: `0x${'00'.repeat(256)}`,
    transactionsRoot: `0x${'44'.repeat(32)}`,
    stateRoot: `0x${'55'.repeat(32)}`,
    receiptsRoot: `0x${'66'.repeat(32)}`,
    miner: ZERO,
    difficulty: '0x0',
    totalDifficulty: '0x0',
    extraData: '0x',
    size: '0x100',
    gasLimit: '0x1c9c380',
    gasUsed: '0x0',
    baseFeePerGas: '0x1',
    mixHash: `0x${'77'.repeat(32)}`,
    transactions: [],
    uncles: [],
  }
}

/** A reader for the first vaults that records what it was asked and answers every read with `gift`. */
function firstVaultReader(gift: unknown) {
  const asked: { address: unknown; abi: unknown; functionName: unknown }[] = []
  const reader = {
    getBlock: async () => ({ number: 777n, timestamp: NOW }),
    multicall: async ({ contracts }: { contracts: readonly { address: unknown; abi: unknown; functionName: unknown }[] }) => {
      asked.push(...contracts)
      return contracts.map(({ functionName }) => ({ status: 'success', result: functionName === 'getGift' ? gift : functionName === 'decimals' ? 18 : 1n }))
    },
  } as unknown as VaultReader
  return { reader, asked }
}

const snapshot = (state: VaultGiftSnapshot['gift']['state'], patch: Partial<VaultGiftSnapshot['gift']> = {}): VaultGiftSnapshot => ({
  blockNumber: BLOCK,
  chainNow: NOW,
  gift: { ...rawGift(), state, ...patch },
  slotsLeft: state === 'Open' ? 1 : 0,
  approverStopped: false,
  approvalEpoch: 0n,
  token: { name: 'NVIDIA', symbol: 'NVDA', decimals: 18 },
  sharesPerSlot: 2n * ONE,
})

const v3Reading = (chainId: VaultChainId, vault: Address, byId: Record<string, VaultGiftSnapshot>): ChainReading => ({
  chain: 'v3',
  readings: { chainId, vault, blockNumber: BLOCK, chainNow: NOW, byId: new Map(Object.entries(byId)) },
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('reading the Sent list vault by vault', () => {
  it('two gifts with the same id in two vaults are two rows', () => {
    const first = sent()
    const v3 = sent({ vault: BASE_V3, claimKey: KEY_B, madeAt: 1_800_000_100 })
    const list = mergeSentSources([first, v3], [], { making: [], sent: [] })
    expect(list.gifts.map(({ sent: gift }) => sentGiftKey(gift))).toEqual([`8453:${BASE_V3}:41`, `8453:${BASE_FIRST}:41`])
    expect(groupSentByVault([first, v3]).map((group) => [group.key, group.giftIds])).toEqual([
      [`8453:${BASE_FIRST}`, [41n]],
      [`8453:${BASE_V3}`, [41n]],
    ])
    const same = mergeSentSources([v3, sent({ vault: BASE_V3.toLowerCase() as Address, madeAt: 5 })], [], { making: [], sent: [] })
    expect(same.gifts).toHaveLength(1)
  })

  it('a record with no vault reads the first vault', async () => {
    const groups = groupSentByVault([sent({ chainId: 56, giftId: '14' }), sent({ giftId: '41' }), sent({ giftId: '41' })])
    expect(groups.map((group) => [group.key, group.vault, group.giftIds])).toEqual([
      [`56:${BNB_FIRST}`, BNB_FIRST, [14n]],
      [`8453:${BASE_FIRST}`, BASE_FIRST, [41n]],
    ])
    const bnb = firstVaultReader({ token: STOCK, sender: SENDER, claimKey: OTHER, expiry: EXPIRY, state: 1, amount: ONE, sealedNote: '0x' })
    const bnbRead = await readSentVault(groups[0] as SentVaultGroup, bnb.reader)
    expect(bnbRead?.chain).toBe('bnb')
    expect(bnb.asked.map((call) => [call.address, call.functionName, call.abi === firstBnbAbi])).toEqual([[BNB_FIRST, 'getGift', true]])
    const baseReader = firstVaultReader({ ...rawGift(), sealedNote: '0x' })
    const baseRead = await readSentVault(groups[1] as SentVaultGroup, baseReader.reader)
    expect(baseRead?.chain).toBe('base')
    expect(baseReader.asked.filter((call) => call.functionName === 'getGift').map((call) => [call.address, call.abi === firstBaseAbi])).toEqual([[BASE_FIRST, true]])
    expect(sentVaultKey(sent({ chainId: 1 }))).toBeNull()
    expect(groupSentByVault([sent({ chainId: 1 }), sent({ giftId: '0' })])).toEqual([])
  })

  it.each([8453, 56] as const)('reads every gift of the version 3 vault on chain %i at one block, in two requests', async (chainId) => {
    const vault = chainId === 8453 ? BASE_V3 : BNB_V3
    const node = v3Node(chainId, vault, new Map([[5n, rawGift()], [6n, rawGift({ slots: 3, claimed: 1 })], [7n, rawGift({ state: 4 })]]))
    const read = await readSentVault({ key: `${chainId}:${vault}`, chainId, vault, giftIds: [5n, 6n, 7n] }, node.reader)
    expect(read?.chain).toBe('v3')
    if (read?.chain !== 'v3') return
    expect(read.readings).toMatchObject({ chainId, vault, blockNumber: BLOCK, chainNow: NOW })
    expect([...read.readings.byId].map(([id, found]) => [id, found.gift.state, found.slotsLeft, found.blockNumber])).toEqual([
      ['5', 'Open', 1, BLOCK],
      ['6', 'Open', 2, BLOCK],
      ['7', 'TakenBack', 0, BLOCK],
    ])
    expect(node.methods.filter((method) => method === 'eth_getBlockByNumber')).toHaveLength(1)
    expect(node.blocks).toHaveLength(2)
    expect(new Set(node.blocks)).toEqual(new Set([numberToHex(BLOCK)]))
  })

  it('leaves out a gift the chain could not read, and calls a vault silent when it answers nothing', async () => {
    const node = v3Node(8453, BASE_V3, new Map<bigint, RawGift | 'revert'>([[5n, rawGift()], [6n, 'revert'], [7n, rawGift({ state: 9 })]]))
    const read = await readVaultSentGifts(8453, BASE_V3, [5n, 6n, 7n], node.reader)
    expect([...(read?.byId.keys() ?? [])]).toEqual(['5'])
    expect(await readVaultSentGifts(8453, BASE_V3, [6n], node.reader)).toBeUndefined()
    expect(await readVaultSentGifts(56, BNB_V3, [5n], v3Node(56, BNB_V3, new Map(), true).reader)).toBeUndefined()
    const throws = {
      getBlock: async () => ({ number: BLOCK, timestamp: NOW }),
      multicall: () => {
        throw new Error('boom')
      },
    } as unknown as VaultReader
    expect(await readVaultSentGifts(56, BNB_V3, [5n, 6n], throws)).toBeUndefined()
    expect(await readVaultSentGifts(8453, BASE_V3, [], node.reader)).toMatchObject({ byId: new Map() })
  })

  it("reads nothing from a vault that is not one of Moi's version 3 vaults on that chain", async () => {
    const node = v3Node(8453, BASE_V3, new Map([[5n, rawGift()]]))
    for (const [chainId, vault] of [
      [8453, BASE_FIRST],
      [8453, BNB_V3],
      [56, BASE_V3],
    ] as const) {
      expect(await readVaultSentGifts(chainId, vault, [5n], node.reader)).toBeUndefined()
    }
    expect(await readSentVault({ key: 'x', chainId: 8453, vault: OTHER, giftIds: [5n] }, node.reader)).toBeUndefined()
    expect(node.methods).toEqual([])
  })

  it('a taken-back gift ends as taken_back', () => {
    const mine = sent({ vault: BASE_V3 })
    const reading = v3Reading(8453, BASE_V3, { '41': snapshot('TakenBack') })
    expect(endedAccordingTo(mine, reading)).toBe('taken_back')
    expect(endedAccordingTo(mine, v3Reading(8453, BASE_V3, { '41': snapshot('TakenBack', { sender: OTHER }) }))).toBeNull()
    expect(endedAccordingTo(mine, v3Reading(8453, BASE_V3, { '41': snapshot('Open') }))).toBeNull()
    expect(endedAccordingTo(sent(), reading)).toBeNull()
    expect(endedAccordingTo(sent({ chainId: 56, vault: BNB_V3 }), reading)).toBeNull()

    const store = new Map<string, string>([['moi:sent', JSON.stringify([mine, sent()])]])
    vi.stubGlobal('localStorage', { getItem: (name: string) => store.get(name) ?? null, setItem: (name: string, value: string) => void store.set(name, value), removeItem: (name: string) => void store.delete(name) })
    const finals = sentFinals(listSent(), new Map([[`8453:${BASE_V3}`, reading]]))
    expect(finals).toEqual({ [`8453:${BASE_V3}:41`]: 'taken_back' })
    expect(sealEnded(finals)).toBe(true)
    expect(listSent().map((gift) => [gift.vault, gift.final, gift.claimKey])).toEqual([
      [BASE_V3, 'taken_back', null],
      [undefined, null, KEY_A],
    ])
  })

  it.each([
    ['Claimed', 'claimed'],
    ['Declined', 'declined'],
    ['Closed', 'closed'],
    ['Refunded', 'refunded'],
  ] as const)('a version 3 gift in state %s ends as %s', (state, final) => {
    expect(endedAccordingTo(sent({ chainId: 56, vault: BNB_V3 }), v3Reading(56, BNB_V3, { '41': snapshot(state) }))).toBe(final)
  })

  it('reads each vault once, keyed by its vault, and says which did not answer', async () => {
    const asked: string[] = []
    const answer = v3Reading(8453, BASE_V3, {})
    const readings = await readSentVaults([sent(), sent({ vault: BASE_V3 }), sent({ giftId: '42', vault: BASE_V3 })], async (group) => {
      asked.push(`${group.key}=${group.giftIds.join(',')}`)
      return group.vault === BASE_V3 ? answer : undefined
    })
    expect(asked).toEqual([`8453:${BASE_FIRST}=41`, `8453:${BASE_V3}=41,42`])
    expect(readingFor(sent(), readings)).toBe('silent')
    expect(readingFor(sent({ vault: BASE_V3 }), readings)).toBe(answer)
    expect(readingFor(sent({ chainId: 1 }), readings)).toBeUndefined()
  })
})

const open = { state: 'Open', expiry: EXPIRY } as const
const personal = (patch: Partial<VaultWayContext> = {}): VaultWayContext => ({ holdsKey: true, sponsored: true, chainNow: NOW, isDrop: false, ...patch })

describe('the ways back for a version 3 gift', () => {
  it('a held, sponsored key offers the Moi-paid hand-back first', () => {
    expect(vaultTakeBackWays(open, personal())).toEqual(['moi_decline', 'take_back'])
    expect(VAULT_WAYS.moi_decline).toEqual({ payer: 'moi', event: 'GiftDeclined' })
    expect(vaultTakeBackWays(open, personal({ holdsKey: 'yes' as never }))).toEqual(['take_back'])
    expect(vaultTakeBackWays(open, personal({ sponsored: 1 as never }))).toEqual(['take_back'])
  })

  it('no key offers takeBack from the sending wallet', () => {
    expect(vaultTakeBackWays(open, personal({ holdsKey: false }))).toEqual(['take_back'])
    expect(vaultTakeBackWays(open, personal({ sponsored: false }))).toEqual(['take_back'])
    expect(vaultTakeBackWays(open, personal({ chainNow: EXPIRY - 1n, holdsKey: false }))).toEqual(['take_back'])
    expect(VAULT_WAYS.take_back).toEqual({ payer: 'sender', event: 'GiftTakenBack' })
  })

  it('an expired personal gift with the key held still offers the Moi-paid hand-back', () => {
    expect(vaultTakeBackWays(open, personal({ chainNow: EXPIRY }))).toEqual(['moi_decline', 'refund'])
    expect(vaultTakeBackWays(open, personal({ chainNow: EXPIRY + 9_999n }))).toEqual(['moi_decline', 'refund'])
    expect(vaultTakeBackWays(open, personal({ chainNow: EXPIRY, holdsKey: false }))).toEqual(['refund'])
    expect(vaultTakeBackWays(open, personal({ chainNow: EXPIRY, sponsored: false }))).toEqual(['refund'])
    expect(VAULT_WAYS.refund).toEqual({ payer: 'any_wallet', event: 'GiftRefunded' })
  })

  it('a drop offers close, and refund after expiry', () => {
    for (const holdsKey of [true, false]) {
      expect(vaultTakeBackWays(open, personal({ isDrop: true, holdsKey }))).toEqual(['close'])
      expect(vaultTakeBackWays(open, personal({ isDrop: true, holdsKey, chainNow: EXPIRY - 1n }))).toEqual(['close'])
      expect(vaultTakeBackWays(open, personal({ isDrop: true, holdsKey, chainNow: EXPIRY }))).toEqual(['close', 'refund'])
    }
    expect(VAULT_WAYS.close).toEqual({ payer: 'sender', event: 'DropClosed' })
  })

  it('offers no way back for a gift that is not open', () => {
    for (const state of ['None', 'Claimed', 'Declined', 'TakenBack', 'Closed', 'Refunded'] as const) {
      expect(vaultTakeBackWays({ state, expiry: EXPIRY }, personal())).toEqual([])
      expect(vaultTakeBackWays({ state, expiry: EXPIRY }, personal({ isDrop: true, chainNow: EXPIRY }))).toEqual([])
    }
  })

  it('counts a slot as sponsored from $0.50 up, split between its people, and an unknown figure as not', () => {
    expect(SPONSOR_FLOOR_MICRO_USD * 100n).toBe(SPONSOR_GAS_FLOOR_USD8)
    expect(SPONSOR_FLOOR_MICRO_USD * 100n).toBe(BASE_SPONSOR_FLOOR_USD8)
    expect(slotSponsored({ usdcIn: '500000', people: 1 })).toBe(true)
    expect(slotSponsored({ usdcIn: '499999', people: 1 })).toBe(false)
    expect(slotSponsored({ usdcIn: '1500000', people: 3 })).toBe(true)
    expect(slotSponsored({ usdcIn: '1499999', people: 3 })).toBe(false)
    for (const usdcIn of ['0', '', '-5', '1e9', ' 500000']) expect(slotSponsored({ usdcIn, people: 1 })).toBe(false)
    for (const people of [0, -1, 1.5, Number.NaN]) expect(slotSponsored({ usdcIn: '25000000', people })).toBe(false)
  })

  it('names every way a version 3 gift can end', () => {
    expect((['Claimed', 'Declined', 'TakenBack', 'Closed', 'Refunded', 'Open', 'None'] as const).map(vaultFinalOf)).toEqual([
      'claimed',
      'declined',
      'taken_back',
      'closed',
      'refunded',
      null,
      null,
    ])
  })
})

describe('the calls a version 3 take-back sends', () => {
  const plain = (abi: Abi, functionName: string) => encodeFunctionData({ abi, functionName, args: [9n] })

  it("builds takeBack, close and refund with Base's v3 ABI and Moi's Builder Code after each", () => {
    for (const [call, functionName] of [
      [takeBackCall(8453, BASE_V3, 9n), 'takeBack'],
      [closeCall(8453, BASE_V3, 9n), 'close'],
      [refundCall(8453, BASE_V3.toLowerCase() as Address, 9n), 'refund'],
    ] as const) {
      expect(call.to).toBe(BASE_V3)
      expect(call.data).toBe(withBuilderCode(plain(b20GiftVaultAbi, functionName)))
      expect(carriesBuilderCode(call.data)).toBe(true)
    }
  })

  it("builds them plain with BNB Chain's v3 ABI, nothing after", () => {
    for (const [call, functionName] of [
      [takeBackCall(56, BNB_V3, 9n), 'takeBack'],
      [closeCall(56, BNB_V3, 9n), 'close'],
      [refundCall(56, BNB_V3, 9n), 'refund'],
    ] as const) {
      expect(call.to).toBe(BNB_V3)
      expect(call.data).toBe(plain(bStockGiftVaultAbi, functionName))
      expect(call.data).toHaveLength(2 + 8 + 64)
      expect(carriesBuilderCode(call.data)).toBe(false)
    }
  })

  it("refuses to build a call for a vault that is not one of Moi's version 3 vaults there, or a gift id outside the vault's range", () => {
    expect(() => takeBackCall(8453, BASE_FIRST, 9n)).toThrow(RangeError)
    expect(() => takeBackCall(56, BASE_V3, 9n)).toThrow(RangeError)
    expect(() => closeCall(8453, OTHER, 9n)).toThrow(RangeError)
    expect(() => refundCall(56, BNB_FIRST, 9n)).toThrow(RangeError)
    expect(() => takeBackCall(8453, BASE_V3, 0n)).toThrow(RangeError)
    expect(() => refundCall(56, BNB_V3, 2n ** 256n)).toThrow(RangeError)
  })

  it("leaves the first Base vault's close and refund exactly as they were", () => {
    expect(closeCall(BASE_FIRST, 9n)).toEqual({ to: BASE_FIRST, data: withBuilderCode(plain(firstBaseAbi, 'close')) })
    expect(refundCall(BASE_FIRST, 9n)).toEqual({ to: BASE_FIRST, data: withBuilderCode(plain(firstBaseAbi, 'refund')) })
  })
})

// The long dash the house rules ban, built from its code so this file never holds one.
const LONG_DASH = String.fromCharCode(8212)
const DAY = '4 July 2027'

describe('what a row says', () => {
  it("every row's label names the gift number and the stock", () => {
    expect(giftLabel(sent({ vault: BASE_V3 }))).toBe('Gift 41 · NVIDIA (NVDA)')
    expect(giftLabel(sent())).toBe('Gift 41 · NVIDIA (NVDA)')
    expect(giftLabel(sent({ chainId: 56, vault: BNB_V3, giftId: '7', name: 'Tesla', ticker: 'TSLAB' }))).toBe('Gift 7 · Tesla (TSLAB)')
    expect(giftLabel(sent({ chainId: 56, giftId: '2', name: '', ticker: 'TSLAB' }))).toBe('Gift 2 · TSLAB')
    expect(giftLabel(sent({ giftId: '3', ticker: '' }))).toBe('Gift 3 · NVIDIA')
    expect(giftLabel(sent({ giftId: '4', name: ' ', ticker: '' }))).toBe('Gift 4 · A stock')
    expect(giftLabel(sent({ giftId: '5', name: 'NVDA', ticker: 'NVDA' }))).toBe('Gift 5 · NVDA')
  })

  it.each([true, false])('the keeper line shows only at $0.50 a slot or more, with the keeper working: %s', (working) => {
    const line = working ? `If nobody opens it by ${DAY}, Moi sends it back to you by itself.` : `If nobody opens it by ${DAY}, you can bring it back from Your gifts.`
    const dropLine = working ? `Whatever nobody has opened by ${DAY}, Moi sends back to you by itself.` : `Whatever nobody has opened by ${DAY}, you can bring back from Your gifts.`
    const keeper = (patch: Partial<SentGift>, gift: Pick<VaultGiftSnapshot['gift'], 'state' | 'expiry'> = open, at = NOW) =>
      keeperLine(sent({ vault: BASE_V3, ...patch }), gift, at, DAY, (patch.people ?? 1) > 1, working)
    expect(keeper({ usdcIn: '500000' })).toBe(line)
    expect(keeper({ usdcIn: '499999' })).toBeNull()
    expect(keeper({ usdcIn: '1500000', people: 3 })).toBe(dropLine)
    expect(keeper({ usdcIn: '1499999', people: 3 })).toBeNull()
    expect(keeper({ usdcIn: '0' })).toBeNull()
    expect(keeper({ chainId: 56, vault: BNB_V3 })).toBe(line)
    expect(keeperLine(sent(), open, NOW, DAY, false, working)).toBeNull()
    expect(keeperLine(sent({ chainId: 56 }), open, NOW, DAY, false, working)).toBeNull()
    expect(keeper({}, { state: 'TakenBack', expiry: EXPIRY })).toBeNull()
    expect(keeper({}, open, EXPIRY)).toBeNull()
    expect(`${line}\n${dropLine}`).not.toMatch(/within a day/)
  })

  it('words the keeper line for one person, and for a drop by what is left unopened', () => {
    expect(VAULT_SENT_WORDS.keeper(DAY, false)).toBe(`If nobody opens it by ${DAY}, Moi sends it back to you by itself.`)
    expect(VAULT_SENT_WORDS.keeper(DAY, true)).toBe(`Whatever nobody has opened by ${DAY}, Moi sends back to you by itself.`)
    expect(keeperLine(sent({ vault: BNB_V3, chainId: 56, usdcIn: '5000000', people: 5 }), open, NOW, DAY, true, true)).toBe(VAULT_SENT_WORDS.keeper(DAY, true))
    expect(keeperLine(sent({ vault: BNB_V3, chainId: 56 }), open, NOW, DAY, false, true)).toBe(VAULT_SENT_WORDS.keeper(DAY, false))
  })

  it('words the line for a keeper not known to work as the way the sender brings the gift back, never "by itself"', () => {
    expect(VAULT_SENT_WORDS.bringBack(DAY, false)).toBe(`If nobody opens it by ${DAY}, you can bring it back from Your gifts.`)
    expect(VAULT_SENT_WORDS.bringBack(DAY, true)).toBe(`Whatever nobody has opened by ${DAY}, you can bring back from Your gifts.`)
    expect(keeperLine(sent({ vault: BNB_V3, chainId: 56, usdcIn: '5000000', people: 5 }), open, NOW, DAY, true, false)).toBe(VAULT_SENT_WORDS.bringBack(DAY, true))
    expect(keeperLine(sent({ vault: BASE_V3 }), open, NOW, DAY, false, false)).not.toMatch(/by itself/)
  })

  it('asks before bringing back a first-vault gift that ran out, promising "by itself" only while the keeper works', () => {
    expect(takeBackAsk('refund', true)).toBe(TAKE_BACK_WORDS.refund.ask)
    expect(takeBackAsk('refund', true)).toContain('by itself')
    expect(takeBackAsk('refund', false)).toBe('This gift ran out of time. Bring its shares back to the wallet that sent it? Any wallet can do this by paying the network fee.')
    for (const way of ['decline', 'close'] as const) {
      expect(takeBackAsk(way, true)).toBe(TAKE_BACK_WORDS[way].ask)
      expect(takeBackAsk(way, false)).toBe(TAKE_BACK_WORDS[way].ask)
    }
  })

  it('words a first-vault Base row by whether its keeper works', () => {
    expect(BASE_SENT_WORDS.waits(DAY, true)).toBe(`Waits until ${DAY}. After that, what is left comes back to your wallet by itself.`)
    expect(BASE_SENT_WORDS.waits(DAY, false)).toBe(`Waits until ${DAY}. After that, you can bring back what is left from Your gifts.`)
    expect(BASE_SENT_WORDS.ranOut(true)).toBe('It comes back to the wallet that sent it by itself.')
    expect(BASE_SENT_WORDS.ranOut(false)).toBe('You can bring it back to the wallet that sent it.')
    expect([BASE_SENT_WORDS.waits(DAY, false), BASE_SENT_WORDS.ranOut(false), takeBackAsk('refund', false)].join('\n')).not.toMatch(/by itself|within a day/)
  })

  it('says before the tap who pays: Moi for its own hand-back, the sending wallet in ETH or BNB for every other way', () => {
    expect(whoPaysLine('moi_decline', 'ETH')).toBe('Moi pays the fee. No wallet opens.')
    for (const way of ['take_back', 'close', 'refund'] as const) {
      expect(whoPaysLine(way, 'ETH')).toBe('Your wallet opens and pays a small ETH fee.')
      expect(whoPaysLine(way, 'BNB')).toBe('Your wallet opens and pays a small BNB fee.')
    }
  })

  it.each<[string, VaultGiftSnapshot, string, string]>([
    ['an open gift', snapshot('Open'), 'Waiting to be opened', 'waiting'],
    ['an open drop', { ...snapshot('Open', { slots: 3, claimed: 1 }), slotsLeft: 2 }, '1 of 3 opened', 'waiting'],
    ['an open gift whose claims Moi stopped', { ...snapshot('Open'), approverStopped: true }, 'Waiting to be opened', 'waiting'],
    ['a gift past its time', { ...snapshot('Open'), chainNow: EXPIRY }, 'Ran out', 'over'],
    ['a drop past its time', { ...snapshot('Open', { slots: 3, claimed: 1 }), slotsLeft: 2, chainNow: EXPIRY }, 'Ran out, 1 of 3 opened', 'over'],
    ['an opened gift', snapshot('Claimed'), 'Opened', 'opened'],
    ['a drop everyone opened', snapshot('Claimed', { slots: 3, claimed: 3 }), 'All opened', 'opened'],
    ['a gift handed back', snapshot('Declined'), 'Returned to you', 'back'],
    ['a gift its sender took back', snapshot('TakenBack'), 'Taken back', 'back'],
    ['a closed drop', snapshot('Closed', { slots: 3, claimed: 1 }), 'Closed, 1 of 3 opened', 'back'],
    ['a refunded gift', snapshot('Refunded'), 'Ran out, returned to you', 'back'],
    ['a refunded drop', snapshot('Refunded', { slots: 3, claimed: 1 }), 'Ran out, 1 of 3 opened', 'back'],
    ['a gift the vault never made', snapshot('None'), 'Not on the chain', 'over'],
  ])('labels %s', (_, read, text, tone) => {
    expect(vaultSentChip(read)).toEqual({ text, tone })
  })

  it('says the lines the order gives, word for word', () => {
    expect(VAULT_SENT_WORDS.takenBack).toBe('You took this gift back. The stock is in your wallet.')
    expect(VAULT_SENT_WORDS.noKey).toBe("This browser doesn't hold this gift's link, so only the wallet that sent it can take it back.")
    expect(VAULT_SENT_WORDS.wrongWallet(SENDER)).toBe(`This isn't the wallet that sent this gift. Connect ${SENDER.slice(0, 6)}${String.fromCharCode(8230)}${SENDER.slice(-4)} to take it back.`)
    expect(VAULT_SENT_WORDS.notSponsored).toBe("Moi doesn't cover the fee for a gift this small. Your wallet can take it back instead.")
    expect(VAULT_SENT_WORDS.confirming).toBe('Waiting for the chain to confirm.')
    expect(VAULT_SENT_WORDS.notConfirmed).toBe('Sent, but not confirmed yet. Reload in a minute.')
  })

  it('says why the way back is the sending wallet only where it is', () => {
    const note = (patch: Partial<VaultWayContext>) => {
      const context = personal(patch)
      return vaultWayNote(vaultTakeBackWays(open, context), context)
    }
    expect(note({})).toBeNull()
    expect(note({ holdsKey: false })).toBe(VAULT_SENT_WORDS.noKey)
    expect(note({ sponsored: false })).toBe(VAULT_SENT_WORDS.notSponsored)
    expect(note({ sponsored: false, chainNow: EXPIRY })).toBe(VAULT_SENT_WORDS.notSponsored)
    expect(note({ holdsKey: false, chainNow: EXPIRY })).toBeNull()
    expect(note({ chainNow: EXPIRY })).toBeNull()
    expect(note({ isDrop: true, holdsKey: false })).toBeNull()
    expect(vaultWayNote([], { holdsKey: false, isDrop: false })).toBeNull()
  })

  it("words the version 3 vault's own errors, and nothing it does not know", () => {
    expect(vaultBackRevertWords('NotSender')).toBe('Only the wallet that sent this gift can take it back.')
    expect(vaultBackRevertWords('GiftExpired')).toBe("This gift has run out, so it can't be taken back now. Bring it back instead.")
    expect(vaultBackRevertWords('PayoutMismatch')).toBe('The stock token moved a different amount than asked, so nothing changed. Try again in a minute.')
    expect(vaultBackRevertWords('BalanceReadGasTooLow')).toBe('The wallet set too little gas for this. Try again and let the wallet set the fee.')
    for (const name of ['GiftNotOpen', 'GiftNotExpired', 'NotADrop', 'NotPersonalGift', 'BadKeySignature']) {
      expect(vaultBackRevertWords(name)).not.toBe('The chain turned that down. Nothing changed.')
    }
    for (const name of [undefined, 'Paused', 'constructor', 'toString', '__proto__']) {
      expect(vaultBackRevertWords(name)).toBe('The chain turned that down. Nothing changed.')
    }
  })

  it('asks before each way, and never promises a gift back within a day or uses a long dash', () => {
    expect(VAULT_TAKE_BACK_WORDS.take_back).toEqual(TAKE_BACK_WORDS.decline)
    expect(VAULT_TAKE_BACK_WORDS.close).toEqual(TAKE_BACK_WORDS.close)
    const everything = [
      ...Object.values(VAULT_TAKE_BACK_WORDS).flatMap((words) => Object.values(words)),
      ...Object.values(VAULT_SENT_WORDS).flatMap((line) => (typeof line === 'string' ? [line] : [false, true].map((drop) => (line as (text: string, drop: boolean) => string)('x', drop)))),
      ...['NotSender', 'GiftExpired', 'PayoutMismatch', 'BalanceReadGasTooLow', 'GiftNotOpen', 'GiftNotExpired', 'NotADrop', 'NotPersonalGift', 'BadKeySignature'].map(vaultBackRevertWords),
      giftLabel(sent()),
    ].join('\n')
    expect(everything).not.toMatch(/within a day/i)
    expect(everything).not.toContain(LONG_DASH)
  })
})
