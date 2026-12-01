// Not covered here: a real Base or BNB Chain node, real gifts, or a wallet. The chain is a stand-in node that
// answers JSON-RPC the way a node would, with each vault's own ABI doing the encoding, so these tests prove this
// site's side of reading a version 3 gift: that everything is read at one block on the vault Moi named, that an
// odd answer is "could not check" and never an open gift, that BNB shares follow the token's own multiplier, that
// only the vault's own event confirms a claim, a hand-back or a take-back, and where each gift stands. A separate
// live check, not part of this suite, reads both vaults on their chains.
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  isAddressEqual,
  multicall3Abi,
  numberToHex,
  parseAbi,
  type Abi,
  type AbiEvent,
  type Address,
  type Hex,
} from 'viem'
import { base, bsc } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { vaultGiftStanding } from '../src/lib/giftView.ts'
import {
  bStockShares,
  confirmVaultClaim,
  confirmVaultDecline,
  confirmVaultTakeBack,
  hasClaimed,
  readVaultGift,
  type VaultChainId,
  type VaultReader,
} from '../src/lib/vaultGiftRead.ts'
import { currentVaultOn, firstVaultOn } from '../src/lib/vaults.ts'

const BASE_VAULT = currentVaultOn(8453)?.address as Address
const BNB_VAULT = currentVaultOn(56)?.address as Address
const OLD_BASE_VAULT = firstVaultOn(8453)?.address as Address
const SENDER = getAddress('0x96e854abddc5c618ca843956d1303017b586ab75')
const RECIPIENT = getAddress('0x2fbe5d18a830abf220ccf3c4e74253ef91496b41')
const OTHER = getAddress('0x1111111111111111111111111111111111111111')
const STOCK = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const CLAIM_KEY = getAddress('0x35b1ba3b702f9986cf4b7c471aa1d528409db1a4')
const ZERO = '0x0000000000000000000000000000000000000000'
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11'
const BLOCK = 40_000_000n
const NOW = 1_800_000_000n
const TX: Hex = `0x${'ab'.repeat(32)}`
const BLOCK_HASH: Hex = `0x${'11'.repeat(32)}`
const ONE = 10n ** 18n
const TOKEN_ABI = [...erc20Abi, ...parseAbi(['function uiMultiplier() view returns (uint256)'])]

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

const openGift = (patch: Partial<RawGift> = {}): RawGift => ({
  sender: SENDER,
  token: STOCK,
  claimKey: CLAIM_KEY,
  gateToken: ZERO,
  amountPerSlot: 2n * ONE,
  gateMin: 0n,
  opensAt: 0n,
  expiry: NOW + 86_400n,
  slots: 1,
  claimed: 0,
  state: 1,
  note: '0x1234',
  ...patch,
})

const NO_GIFT: RawGift = { ...openGift(), sender: ZERO, token: ZERO, claimKey: ZERO, amountPerSlot: 0n, expiry: 0n, state: 0, note: '0x' }

type Revert = 'revert'
type NodeAnswers = {
  gift?: RawGift | Revert
  slotsLeft?: number | Revert
  stopped?: boolean | Revert
  epoch?: bigint | Revert
  name?: string | Revert
  symbol?: string | Revert
  decimals?: number | Revert
  sharesPerSlot?: bigint | Revert
  uiMultiplier?: bigint | Revert
  claimedBy?: boolean | Revert
  receipt?: object
}

const abiOf = (chainId: VaultChainId): Abi => (chainId === 8453 ? b20GiftVaultAbi : bStockGiftVaultAbi)

/** A node on `chainId` serving vault `vault`, plus the block tag of every eth_call it was asked. */
function standIn(chainId: VaultChainId, vault: Address, answers: NodeAnswers = {}) {
  const abi = abiOf(chainId)
  const blocks: string[] = []
  const methods: string[] = []
  const gift = answers.gift ?? openGift()
  const value = <T,>(given: T | Revert | undefined, fallback: T): T | Revert => (given === undefined ? fallback : given)
  const vaultAnswer = (functionName: string): unknown | Revert => {
    switch (functionName) {
      case 'getGift':
        return gift
      case 'slotsLeft':
        return value(answers.slotsLeft, gift === 'revert' || gift.state !== 1 ? 0 : gift.slots - gift.claimed)
      case 'approverStopped':
        return value(answers.stopped, false)
      case 'approvalEpoch':
        return value(answers.epoch, 0n)
      case 'giftSharesPerSlot':
        return value(answers.sharesPerSlot, 30_000_000_000_000_000n)
      case 'hasClaimed':
        return value(answers.claimedBy, false)
      default:
        return 'revert'
    }
  }
  const tokenAnswer = (functionName: string): unknown | Revert => {
    switch (functionName) {
      case 'name':
        return value(answers.name, 'NVIDIA xStock')
      case 'symbol':
        return value(answers.symbol, 'NVDAx')
      case 'decimals':
        return value(answers.decimals, 18)
      case 'uiMultiplier':
        return value(answers.uiMultiplier, ONE)
      default:
        return 'revert'
    }
  }
  const call = (to: Address, data: Hex): { success: boolean; returnData: Hex } => {
    const [target, targetAbi, answer] = isAddressEqual(to, vault) ? [vault, abi, vaultAnswer] : isAddressEqual(to, STOCK) ? [STOCK, TOKEN_ABI as Abi, tokenAnswer] : [null, null, null]
    if (target === null) return { success: false, returnData: '0x' }
    const { functionName } = decodeFunctionData({ abi: targetAbi, data })
    const result = answer(functionName)
    if (result === 'revert') return { success: false, returnData: '0x' }
    return { success: true, returnData: encodeFunctionResult({ abi: targetAbi, functionName, result } as never) }
  }
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    methods.push(method)
    const list = (params ?? []) as unknown[]
    if (method === 'eth_getBlockByNumber') return blockJson()
    if (method === 'eth_getTransactionReceipt') return answers.receipt ?? null
    if (method === 'eth_call') {
      const { to, data } = list[0] as { to: Address; data: Hex }
      blocks.push(String(list[1]))
      if (isAddressEqual(to, MULTICALL3)) {
        const decoded = decodeFunctionData({ abi: multicall3Abi, data })
        const calls = decoded.args[0] as readonly { target: Address; callData: Hex }[]
        return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: calls.map((c) => call(c.target, c.callData)) })
      }
      const direct = call(to, data)
      if (!direct.success) throw new Error('execution reverted')
      return direct.returnData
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
    hash: BLOCK_HASH,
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

type Log = Readonly<{ address: Address; topics: Hex[]; data: Hex }>

/** A log as `address` would write `eventName` from `abi`, encoded by the ABI itself. */
function eventLog(abi: Abi, address: Address, eventName: string, args: Record<string, unknown>): Log {
  const event = abi.find((item): item is AbiEvent => item.type === 'event' && item.name === eventName)
  if (event === undefined) throw new Error(`The ABI has no event ${eventName}.`)
  const indexed = Object.fromEntries(event.inputs.filter((input) => input.indexed).map((input) => [input.name, args[input.name ?? '']]))
  const plain = event.inputs.filter((input) => !input.indexed)
  return {
    address,
    topics: encodeEventTopics({ abi: [event], eventName, args: indexed } as never) as Hex[],
    data: encodeAbiParameters(plain, plain.map((input) => args[input.name ?? ''])),
  }
}

function receiptJson(to: Address, logs: readonly Log[], status: '0x1' | '0x0' = '0x1') {
  return {
    blockHash: BLOCK_HASH,
    blockNumber: numberToHex(BLOCK),
    contractAddress: null,
    cumulativeGasUsed: '0x5208',
    effectiveGasPrice: '0x1',
    from: SENDER,
    gasUsed: '0x5208',
    logs: logs.map((log, index) => ({
      ...log,
      blockHash: BLOCK_HASH,
      blockNumber: numberToHex(BLOCK),
      logIndex: numberToHex(index),
      transactionHash: TX,
      transactionIndex: '0x0',
      removed: false,
    })),
    logsBloom: `0x${'00'.repeat(256)}`,
    status,
    to,
    transactionHash: TX,
    transactionIndex: '0x0',
    type: '0x2',
  }
}

const claimedLog = (chainId: VaultChainId, address: Address, patch: Record<string, unknown> = {}) =>
  eventLog(abiOf(chainId), address, 'GiftClaimed', { giftId: 5n, recipient: RECIPIENT, submitter: OTHER, amount: 2n * ONE, claimedSoFar: 1, ...patch })

const backLog = (chainId: VaultChainId, address: Address, eventName: string, patch: Record<string, unknown> = {}) =>
  eventLog(abiOf(chainId), address, eventName, { giftId: 5n, sender: SENDER, amount: 2n * ONE, unclaimedSlots: 1, ...patch })

describe('readVaultGift', () => {
  it('reads a Base gift, the approver standing and the token, every read at one block', async () => {
    const node = standIn(8453, BASE_VAULT, { epoch: 4n })
    const read = await readVaultGift(8453, BASE_VAULT, 5n, node.reader)
    expect(read.kind).toBe('gift')
    if (read.kind !== 'gift') return
    const { snapshot } = read
    expect(snapshot.blockNumber).toBe(BLOCK)
    expect(snapshot.chainNow).toBe(NOW)
    expect(snapshot.gift).toEqual({ ...openGift(), state: 'Open' })
    expect(snapshot.slotsLeft).toBe(1)
    expect(snapshot.approverStopped).toBe(false)
    expect(snapshot.approvalEpoch).toBe(4n)
    expect(snapshot.token).toEqual({ name: 'NVIDIA xStock', symbol: 'NVDAx', decimals: 18 })
    expect(snapshot.sharesPerSlot).toBe(30_000_000_000_000_000n)
    expect(node.blocks.length).toBe(2)
    expect(new Set(node.blocks)).toEqual(new Set([numberToHex(BLOCK)]))
  })

  it('BNB shares follow the multiplier', async () => {
    const at = async (uiMultiplier: bigint) => {
      const read = await readVaultGift(56, BNB_VAULT, 5n, standIn(56, BNB_VAULT, { uiMultiplier }).reader)
      return read.kind === 'gift' ? read.snapshot.sharesPerSlot : 'not read'
    }
    expect(await at(ONE)).toBe(2n * ONE)
    expect(await at((3n * ONE) / 2n)).toBe(3n * ONE)
    expect(await at(ONE / 2n)).toBe(ONE)
    expect(bStockShares(2n * ONE, (3n * ONE) / 2n)).toBe(3n * ONE)
    // Integer math rounds down, never up.
    expect(bStockShares(1n, ONE - 1n)).toBe(0n)
    expect(bStockShares(0n, 5n * ONE)).toBe(0n)
    expect(() => bStockShares(-1n, ONE)).toThrow(RangeError)
    expect(() => bStockShares(ONE, -1n)).toThrow(RangeError)
  })

  it('reads a gift the vault never made as None, with the approver standing still read', async () => {
    const node = standIn(56, BNB_VAULT, { gift: NO_GIFT, stopped: true, epoch: 2n })
    const read = await readVaultGift(56, BNB_VAULT, 999_999n, node.reader)
    expect(read.kind).toBe('gift')
    if (read.kind !== 'gift') return
    expect(read.snapshot.gift.state).toBe('None')
    expect(read.snapshot.approverStopped).toBe(true)
    expect(read.snapshot.approvalEpoch).toBe(2n)
    expect(read.snapshot.token).toEqual({ name: null, symbol: null, decimals: null })
    expect(read.snapshot.sharesPerSlot).toBeNull()
    expect(node.blocks.length).toBe(1)
  })

  it('answers unreachable for a state number the vault does not have, never open', async () => {
    const read = await readVaultGift(8453, BASE_VAULT, 5n, standIn(8453, BASE_VAULT, { gift: openGift({ state: 7 }) }).reader)
    expect(read).toEqual({ kind: 'unreachable' })
  })

  it.each([
    ['the gift', { gift: 'revert' }],
    ['the slots left', { slotsLeft: 'revert' }],
    ['the approver stop', { stopped: 'revert' }],
    ['the approval epoch', { epoch: 'revert' }],
  ] as const)('answers unreachable when %s cannot be read', async (_, answers) => {
    const read = await readVaultGift(56, BNB_VAULT, 5n, standIn(56, BNB_VAULT, answers as NodeAnswers).reader)
    expect(read).toEqual({ kind: 'unreachable' })
  })

  it('answers unreachable when the node does not answer at all', async () => {
    const silent = { getBlock: () => Promise.reject(new Error('no node')) } as unknown as VaultReader
    expect(await readVaultGift(8453, BASE_VAULT, 5n, silent)).toEqual({ kind: 'unreachable' })
  })

  it('leaves the name, decimals and shares null when the token will not say', async () => {
    const base = await readVaultGift(8453, BASE_VAULT, 5n, standIn(8453, BASE_VAULT, { name: 'revert', decimals: 'revert', sharesPerSlot: 'revert' }).reader)
    const bnb = await readVaultGift(56, BNB_VAULT, 5n, standIn(56, BNB_VAULT, { uiMultiplier: 'revert' }).reader)
    expect(base.kind === 'gift' && base.snapshot.token).toEqual({ name: null, symbol: 'NVDAx', decimals: null })
    expect(base.kind === 'gift' && base.snapshot.sharesPerSlot).toBeNull()
    expect(bnb.kind === 'gift' && bnb.snapshot.sharesPerSlot).toBeNull()
  })

  it.each([
    ['the first Base vault', 8453, OLD_BASE_VAULT, 5n],
    ['an address that is no vault of Moi', 8453, OTHER, 5n],
    ['the BNB vault named on Base', 8453, BNB_VAULT, 5n],
    ['gift id zero', 56, BNB_VAULT, 0n],
    ['a gift id past uint256', 56, BNB_VAULT, 2n ** 256n],
  ] as const)('reads nothing for %s', async (_, chainId, vault, giftId) => {
    const node = standIn(chainId, vault)
    expect(await readVaultGift(chainId, vault, giftId, node.reader)).toEqual({ kind: 'not_a_gift' })
    expect(node.methods).toEqual([])
  })

  it('accepts the vault in lowercase and reads the registry address', async () => {
    const node = standIn(8453, BASE_VAULT)
    const read = await readVaultGift(8453, BASE_VAULT.toLowerCase(), 5n, node.reader)
    expect(read.kind).toBe('gift')
  })
})

describe('hasClaimed', () => {
  it("answers the vault's own hasClaimed", async () => {
    expect(await hasClaimed(8453, BASE_VAULT, 5n, RECIPIENT, standIn(8453, BASE_VAULT, { claimedBy: true }).reader)).toBe(true)
    expect(await hasClaimed(56, BNB_VAULT, 5n, RECIPIENT, standIn(56, BNB_VAULT, { claimedBy: false }).reader)).toBe(false)
  })

  it('answers undefined when it cannot be told', async () => {
    expect(await hasClaimed(56, BNB_VAULT, 5n, RECIPIENT, standIn(56, BNB_VAULT, { claimedBy: 'revert' }).reader)).toBeUndefined()
    expect(await hasClaimed(56, BNB_VAULT, 5n, 'not a wallet', standIn(56, BNB_VAULT).reader)).toBeUndefined()
    expect(await hasClaimed(56, OTHER, 5n, RECIPIENT, standIn(56, OTHER).reader)).toBeUndefined()
  })
})

describe('confirmations', () => {
  it.each([8453, 56] as const)("confirms a claim on chain %i only on the vault's own GiftClaimed, with its amount", async (chainId) => {
    const vault = chainId === 8453 ? BASE_VAULT : BNB_VAULT
    const node = standIn(chainId, vault, { receipt: receiptJson(vault, [claimedLog(chainId, vault)]) })
    expect(await confirmVaultClaim(chainId, vault, TX, { giftId: 5n, recipient: RECIPIENT }, node.reader)).toEqual({ kind: 'confirmed', amount: 2n * ONE })
  })

  it('a confirmation from another address is not_seen', async () => {
    for (const elsewhere of [STOCK, OTHER, OLD_BASE_VAULT]) {
      const node = standIn(8453, BASE_VAULT, { receipt: receiptJson(BASE_VAULT, [claimedLog(8453, elsewhere)]) })
      expect(await confirmVaultClaim(8453, BASE_VAULT, TX, { giftId: 5n, recipient: RECIPIENT }, node.reader)).toEqual({ kind: 'not_seen' })
    }
  })

  it('a claim of another gift, or to another wallet, is not_seen', async () => {
    const logs = [claimedLog(56, BNB_VAULT, { giftId: 6n }), claimedLog(56, BNB_VAULT, { recipient: OTHER })]
    const node = standIn(56, BNB_VAULT, { receipt: receiptJson(BNB_VAULT, logs) })
    expect(await confirmVaultClaim(56, BNB_VAULT, TX, { giftId: 5n, recipient: RECIPIENT }, node.reader)).toEqual({ kind: 'not_seen' })
  })

  it('an undone transaction is failed, with its block', async () => {
    const node = standIn(8453, BASE_VAULT, { receipt: receiptJson(BASE_VAULT, [], '0x0') })
    expect(await confirmVaultClaim(8453, BASE_VAULT, TX, { giftId: 5n, recipient: RECIPIENT }, node.reader)).toEqual({ kind: 'failed', blockNumber: BLOCK })
  })

  it('no receipt in time, a malformed hash or a vault Moi does not run is not_seen', async () => {
    const waiting = { waitForTransactionReceipt: () => Promise.reject(new Error('timed out')) } as unknown as VaultReader
    expect(await confirmVaultClaim(8453, BASE_VAULT, TX, { giftId: 5n, recipient: RECIPIENT }, waiting)).toEqual({ kind: 'not_seen' })
    const node = standIn(8453, BASE_VAULT, { receipt: receiptJson(BASE_VAULT, [claimedLog(8453, BASE_VAULT)]) })
    expect(await confirmVaultClaim(8453, BASE_VAULT, '0xab', { giftId: 5n, recipient: RECIPIENT }, node.reader)).toEqual({ kind: 'not_seen' })
    expect(await confirmVaultClaim(8453, OLD_BASE_VAULT, TX, { giftId: 5n, recipient: RECIPIENT }, node.reader)).toEqual({ kind: 'not_seen' })
  })

  it('confirms a hand-back on GiftDeclined to the sender, and never on a claim', async () => {
    const declined = standIn(56, BNB_VAULT, { receipt: receiptJson(BNB_VAULT, [backLog(56, BNB_VAULT, 'GiftDeclined')]) })
    expect(await confirmVaultDecline(56, BNB_VAULT, TX, { giftId: 5n, sender: SENDER }, declined.reader)).toEqual({ kind: 'confirmed', amount: 2n * ONE })
    const toOther = standIn(56, BNB_VAULT, { receipt: receiptJson(BNB_VAULT, [backLog(56, BNB_VAULT, 'GiftDeclined', { sender: OTHER })]) })
    expect(await confirmVaultDecline(56, BNB_VAULT, TX, { giftId: 5n, sender: SENDER }, toOther.reader)).toEqual({ kind: 'not_seen' })
    const claimed = standIn(56, BNB_VAULT, { receipt: receiptJson(BNB_VAULT, [claimedLog(56, BNB_VAULT)]) })
    expect(await confirmVaultDecline(56, BNB_VAULT, TX, { giftId: 5n, sender: SENDER }, claimed.reader)).toEqual({ kind: 'not_seen' })
  })

  it.each([
    [8453, 'GiftTakenBack'],
    [8453, 'DropClosed'],
    [56, 'GiftRefunded'],
    [56, 'GiftTakenBack'],
  ] as const)("confirms a take-back on chain %i on the vault's own %s", async (chainId, event) => {
    const vault = chainId === 8453 ? BASE_VAULT : BNB_VAULT
    const node = standIn(chainId, vault, { receipt: receiptJson(vault, [backLog(chainId, vault, event)]) })
    expect(await confirmVaultTakeBack(chainId, vault, TX, { giftId: 5n, sender: SENDER, event }, node.reader)).toEqual({ kind: 'confirmed', amount: 2n * ONE })
  })

  it('counts a take-back only on the event the call that was sent ends in', async () => {
    const node = standIn(8453, BASE_VAULT, { receipt: receiptJson(BASE_VAULT, [backLog(8453, BASE_VAULT, 'DropClosed'), backLog(8453, BASE_VAULT, 'GiftDeclined')]) })
    expect(await confirmVaultTakeBack(8453, BASE_VAULT, TX, { giftId: 5n, sender: SENDER, event: 'GiftTakenBack' }, node.reader)).toEqual({ kind: 'not_seen' })
    expect(await confirmVaultTakeBack(8453, BASE_VAULT, TX, { giftId: 5n, sender: SENDER, event: 'GiftClaimed' as never }, node.reader)).toEqual({ kind: 'not_seen' })
  })
})

describe('vaultGiftStanding', () => {
  const gift = (state: Parameters<typeof vaultGiftStanding>[0]['state'], patch: Partial<{ opensAt: bigint; expiry: bigint; slots: number; claimed: number }> = {}) => ({
    state,
    opensAt: 0n,
    expiry: NOW + 86_400n,
    slots: 3,
    claimed: 1,
    ...patch,
  })

  it('missing: the vault never made it', () => expect(vaultGiftStanding(gift('None'), NOW, 0, false)).toBe('missing'))
  it('claimed: every slot went', () => expect(vaultGiftStanding(gift('Claimed'), NOW, 0, false)).toBe('claimed'))
  it('declined: handed back', () => expect(vaultGiftStanding(gift('Declined'), NOW, 0, false)).toBe('declined'))
  it('taken_back: the sender took it back', () => expect(vaultGiftStanding(gift('TakenBack'), NOW, 0, false)).toBe('taken_back'))
  it('closed: the sender closed the drop', () => expect(vaultGiftStanding(gift('Closed'), NOW, 0, false)).toBe('closed'))
  it('refunded: it went back after expiry', () => expect(vaultGiftStanding(gift('Refunded'), NOW, 0, false)).toBe('refunded'))
  it('expired: open at or past its expiry by chain time, even with claims stopped', () => {
    expect(vaultGiftStanding(gift('Open', { expiry: NOW }), NOW, 2, false)).toBe('expired')
    expect(vaultGiftStanding(gift('Open', { expiry: NOW }), NOW, 2, true)).toBe('expired')
  })
  it('full: open with no slot left', () => {
    expect(vaultGiftStanding(gift('Open'), NOW, 0, false)).toBe('full')
    expect(vaultGiftStanding(gift('Open', { claimed: 3 }), NOW, 2, false)).toBe('full')
  })
  it('not_open_yet: before its open time', () => expect(vaultGiftStanding(gift('Open', { opensAt: NOW + 1n }), NOW, 2, false)).toBe('not_open_yet'))
  it('claims_stopped: open, but Moi has stopped every claim', () => expect(vaultGiftStanding(gift('Open'), NOW, 2, true)).toBe('claims_stopped'))
  it('ready: open, in its window, with a slot left and claims running', () => {
    expect(vaultGiftStanding(gift('Open', { opensAt: NOW }), NOW, 2, false)).toBe('ready')
    expect(vaultGiftStanding(gift('Open'), NOW, 2, 'yes' as never)).toBe('claims_stopped')
    expect(vaultGiftStanding(gift('Broken' as never), NOW, 2, false)).toBe('missing')
  })
})
