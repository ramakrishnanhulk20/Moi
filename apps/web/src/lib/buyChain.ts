import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { parseAddress } from '@moi/escrow/registry'
import { giftState, type GiftState } from '@moi/escrow/state'
import { BASE_USDC } from '@moi/escrow/typedData'
import { erc20Abi, getAbiItem, parseEventLogs, type Address, type Hex, type Log, type PublicClient } from 'viem'
import { readerFor } from './giftRead.ts'

// What the Base send page reads from Moi's version 3 vault, always through Moi's own reader for Base and never
// through the wallet's node, which is the sender's to choose and so could answer anything. A purchase counts as made
// only when its mined receipt, read here, shows the vault's own events for it and the vault's record agrees.

/** The reads this file makes. Narrow, so a test can stand in a client over a scripted node. */
export type BuyChainClient = Pick<PublicClient, 'readContract' | 'getBalance' | 'getCode' | 'getTransactionReceipt' | 'getLogs' | 'getBlockNumber'>

/** A version 3 gift as getGift answers it, with its state named for a version 3 vault. */
export type VaultGift = Readonly<{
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
  state: GiftState<'v3'>
  note: Hex
}>

/** What a purchase must show to count: who paid, the key the gift is sealed to, the stock, and the agreed amounts. */
export type ReadBackExpect = Readonly<{ payer: Address; keyAddress: Address; token: Address; minStockOut: bigint; amountIn: bigint }>

/**
 * Why a purchase was not read back. 'not_seen': its receipt, or the gift at its block, was not read in time.
 * 'reverted': it was mined and undone. 'no_gift': no single GiftCreated from this vault for this payer, key and stock.
 * 'no_purchase': no single GiftBought for that gift and payer spending at most the amount asked and receiving at
 * least the minimum. 'gift_disagrees': the vault's own record of the gift is not open, or names another sender, key
 * or stock, or holds more than was received.
 */
export type ReadBackRefusal = 'not_seen' | 'reverted' | 'no_gift' | 'no_purchase' | 'gift_disagrees'

export type ReadBack = Readonly<{ giftId: bigint; received: bigint }> | ReadBackRefusal

/** What became of a transaction: mined and worked, mined and undone, or not seen in time. */
export type Mined = 'success' | 'reverted' | 'unknown'

/** How long a receipt is waited for: `tries` reads, `gapMs` apart. */
export type ReceiptWait = Readonly<{ tries: number; gapMs: number }>

/** Two minutes: a Base purchase lands in seconds, and a node behind by more than this is not one to wait on. */
export const RECEIPT_WAIT: ReceiptWait = Object.freeze({ tries: 80, gapMs: 1_500 })

/** The most blocks one search for a gift's transaction reads. Base makes about five a second, so this is over half an hour. */
export const GIFT_TX_MOST_BLOCKS = 10_000n

export type BaseBuyChain = Readonly<{
  /** The id the vault gives its next gift. Throws when the chain does not answer. */
  nextGiftId: () => Promise<bigint>
  /** Whether the vault has ever made a gift with this key address. Throws when the chain does not answer. */
  keyUsed: (keyAddress: Address) => Promise<boolean>
  /** The gift with this id, at `blockNumber` when given. A state of 'None' means no such gift. Throws when the chain does not answer. */
  getGift: (giftId: bigint, blockNumber?: bigint) => Promise<VaultGift>
  /** One slot of the gift as the stock token counts shares. Throws when the chain does not answer. */
  giftSharesPerSlot: (giftId: bigint) => Promise<bigint>
  /** USDC held, in its 6-decimal units. Throws when the chain does not answer. */
  usdcBalance: (owner: Address) => Promise<bigint>
  /** ETH held, in wei. Throws when the chain does not answer. */
  ethBalance: (owner: Address) => Promise<bigint>
  /** True when the address holds code: a deployed smart wallet, or a plain account that has delegated to code. Throws when the chain does not answer. */
  hasCode: (address: Address) => Promise<boolean>
  /** Waits for a transaction's receipt. Never throws. */
  waitMined: (hash: Hex) => Promise<Mined>
  /** The transaction that made gift `giftId`, from the vault's GiftCreated at or after `fromBlock`, or null. Never throws. */
  giftTx: (giftId: bigint, fromBlock: bigint) => Promise<Hex | null>
  /** Reads a purchase back from its mined receipt and the vault's record. Never throws. */
  readBack: (hash: Hex, expect: ReadBackExpect) => Promise<ReadBack>
}>

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const same = (a: unknown, b: unknown): boolean => {
  const left = parseAddress(a)
  return left !== null && left === parseAddress(b)
}

const giftCreated = getAbiItem({ abi: b20GiftVaultAbi, name: 'GiftCreated' })

/**
 * The vault reads for Moi's version 3 vault on Base at `vault`, on `client`: Moi's own Base reader unless a test
 * hands another. Throws when no reader exists for Base.
 */
export function baseBuyChain(vault: Address, client?: BuyChainClient, wait: ReceiptWait = RECEIPT_WAIT): BaseBuyChain {
  const reader: BuyChainClient | undefined = client ?? readerFor(8453)
  if (reader === undefined) throw new Error('No reader for Base.')
  const about = { address: vault, abi: b20GiftVaultAbi } as const

  const rawGift = (giftId: bigint, blockNumber?: bigint) =>
    reader.readContract({ ...about, functionName: 'getGift', args: [giftId], ...(blockNumber === undefined ? {} : { blockNumber }) })
  // giftState throws for a state number a version 3 vault does not have: never read as Open or as anything else.
  const named = (gift: Awaited<ReturnType<typeof rawGift>>): VaultGift => ({ ...gift, state: giftState('v3', gift.state) })

  // Retries a read until it answers, for a node a block or two behind the one that mined the purchase.
  const patiently = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
    for (let tries = 0; tries < wait.tries; tries += 1) {
      if (tries > 0) await pause(wait.gapMs)
      try {
        return await read()
      } catch {
        // Read again after the gap.
      }
    }
    return undefined
  }

  const receiptOf = (hash: Hex) => patiently(() => reader.getTransactionReceipt({ hash }))

  return {
    nextGiftId: () => reader.readContract({ ...about, functionName: 'nextGiftId' }),
    keyUsed: (keyAddress) => reader.readContract({ ...about, functionName: 'keyUsed', args: [keyAddress] }),
    getGift: async (giftId, blockNumber) => named(await rawGift(giftId, blockNumber)),
    giftSharesPerSlot: (giftId) => reader.readContract({ ...about, functionName: 'giftSharesPerSlot', args: [giftId] }),
    usdcBalance: (owner) => reader.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
    ethBalance: (owner) => reader.getBalance({ address: owner }),
    hasCode: async (address) => {
      const code = await reader.getCode({ address })
      return code !== undefined && code !== '0x'
    },
    async waitMined(hash) {
      const receipt = await receiptOf(hash)
      if (receipt === undefined) return 'unknown'
      return receipt.status === 'success' ? 'success' : 'reverted'
    },
    async giftTx(giftId, fromBlock) {
      try {
        const latest = await reader.getBlockNumber({ cacheTime: 0 })
        const from = latest - fromBlock > GIFT_TX_MOST_BLOCKS ? latest - GIFT_TX_MOST_BLOCKS : fromBlock
        const logs = await reader.getLogs({ address: vault, event: giftCreated, args: { giftId }, fromBlock: from, toBlock: latest })
        const ours = logs.filter((log) => same(log.address, vault) && log.args.giftId === giftId)
        return ours.length === 1 ? (ours[0]?.transactionHash ?? null) : null
      } catch {
        return null
      }
    },
    async readBack(hash, expect) {
      const receipt = await receiptOf(hash)
      if (receipt === undefined) return 'not_seen'
      if (receipt.status !== 'success') return 'reverted'
      // Only the vault's own logs count: another contract can emit an event with the same shape.
      const logs = (receipt.logs as Log[]).filter((log) => same(log.address, vault))
      const created = parseEventLogs({ abi: b20GiftVaultAbi, eventName: 'GiftCreated', logs }).filter(
        (log) => same(log.args.sender, expect.payer) && same(log.args.claimKey, expect.keyAddress) && same(log.args.token, expect.token),
      )
      const giftId = created.length === 1 ? created[0]?.args.giftId : undefined
      if (giftId === undefined) return 'no_gift'
      const bought = parseEventLogs({ abi: b20GiftVaultAbi, eventName: 'GiftBought', logs }).filter(
        (log) => log.args.giftId === giftId && same(log.args.payer, expect.payer),
      )
      const purchase = bought.length === 1 ? bought[0]?.args : undefined
      if (purchase === undefined || purchase.amountIn > expect.amountIn || purchase.received < expect.minStockOut) return 'no_purchase'
      const raw = await patiently(() => rawGift(giftId, receipt.blockNumber))
      if (raw === undefined) return 'not_seen'
      let gift: VaultGift
      try {
        gift = named(raw)
      } catch {
        return 'gift_disagrees'
      }
      const agrees =
        gift.state === 'Open' &&
        same(gift.sender, expect.payer) &&
        same(gift.claimKey, expect.keyAddress) &&
        same(gift.token, expect.token) &&
        gift.amountPerSlot > 0n &&
        gift.amountPerSlot * BigInt(gift.slots) <= purchase.received
      return agrees ? { giftId, received: purchase.received } : 'gift_disagrees'
    },
  }
}
