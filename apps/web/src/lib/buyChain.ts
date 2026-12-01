import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { parseAddress } from '@moi/escrow/registry'
import { giftState, type GiftState } from '@moi/escrow/state'
import { BASE_USDC } from '@moi/escrow/typedData'
import { erc20Abi, parseEventLogs, type Address, type Hex, type Log, type PublicClient } from 'viem'
import { findGiftByKey } from './buyRecovery.ts'
import { readerFor } from './giftRead.ts'

// What the Base send page reads from Moi's version 3 vault, always through Moi's own reader for Base and never
// through the wallet's node, which is the sender's to choose and so could answer anything. A purchase counts as made
// only when its mined receipt, read here, shows the vault's own events for it and the vault's record agrees, or, when
// the wallet names no transaction, when the vault's own record holds a gift by this payer under this key.

/**
 * The reads this file makes. Narrow, so a test can stand in a client over a scripted node. It holds no getLogs on
 * purpose: Base's public node, which the browser reads through, refuses eth_getLogs with HTTP 429 every time.
 */
export type BuyChainClient = Pick<PublicClient, 'readContract' | 'getBalance' | 'getCode' | 'getTransactionReceipt'>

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
 * Why a purchase was not read back. 'not_seen': its receipt, or the gift at its block, was not read in time, or a
 * gift looked for by its key was not found in time. 'reverted': it was mined and undone. 'no_gift': no single
 * GiftCreated from this vault for this payer, key and stock. 'no_purchase': no single GiftBought for that gift and
 * payer spending at most the amount asked and receiving at least the minimum. 'gift_disagrees': the vault's own
 * record of the gift is not open, or names another sender, key or stock, or holds more than was received, or nothing.
 */
export type ReadBackRefusal = 'not_seen' | 'reverted' | 'no_gift' | 'no_purchase' | 'gift_disagrees'

export type ReadBack = Readonly<{ giftId: bigint; received: bigint }> | ReadBackRefusal

/** What became of a transaction: mined and worked, mined and undone, or not seen in time. */
export type Mined = 'success' | 'reverted' | 'unknown'

/** How long a receipt is waited for: `tries` reads, `gapMs` apart. */
export type ReceiptWait = Readonly<{ tries: number; gapMs: number }>

/** Two minutes: a Base purchase lands in seconds, and a node behind by more than this is not one to wait on. */
export const RECEIPT_WAIT: ReceiptWait = Object.freeze({ tries: 80, gapMs: 1_500 })

/**
 * About a minute, at the receipt wait's own pace: how long a gift is looked for by its key when the wallet named no
 * transaction. Over this, the run stops and the gift is looked for again from the unfinished list.
 */
export const KEY_FIND_WAIT: ReceiptWait = Object.freeze({ tries: 40, gapMs: 1_500 })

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
  /** Reads a purchase back from its mined receipt and the vault's record. Never throws. */
  readBack: (hash: Hex, expect: ReadBackExpect) => Promise<ReadBack>
  /**
   * Finds the gift `expect.payer` made under `expect.keyAddress`, with eth_call alone: the key's use, then the vault's
   * gifts from nextGiftId - 1 down to `firstId` (findGiftByKey). Looked for again at the key wait's pace while the
   * key reads as unused or a read fails; 'not_seen' once the wait is over. The gift must be open, of `expect.token`
   * and hold something, or it is 'gift_disagrees'. Never throws.
   */
  giftByKey: (expect: ReadBackExpect, firstId: bigint) => Promise<ReadBack>
}>

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const same = (a: unknown, b: unknown): boolean => {
  const left = parseAddress(a)
  return left !== null && left === parseAddress(b)
}

/**
 * The vault reads for Moi's version 3 vault on Base at `vault`, on `client`: Moi's own Base reader unless a test
 * hands another. `wait` paces the receipt reads and `keyWait` the look for a gift by its key. Throws when no reader
 * exists for Base.
 */
export function baseBuyChain(vault: Address, client?: BuyChainClient, wait: ReceiptWait = RECEIPT_WAIT, keyWait: ReceiptWait = KEY_FIND_WAIT): BaseBuyChain {
  const reader: BuyChainClient | undefined = client ?? readerFor(8453)
  if (reader === undefined) throw new Error('No reader for Base.')
  const about = { address: vault, abi: b20GiftVaultAbi } as const

  const rawGift = (giftId: bigint, blockNumber?: bigint) =>
    reader.readContract({ ...about, functionName: 'getGift', args: [giftId], ...(blockNumber === undefined ? {} : { blockNumber }) })
  // giftState throws for a state number a version 3 vault does not have: never read as Open or as anything else.
  const named = (gift: Awaited<ReturnType<typeof rawGift>>): VaultGift => ({ ...gift, state: giftState('v3', gift.state) })

  // Retries a read until it answers, for a node a block or two behind the one that mined the purchase. A read that
  // answers undefined has not found what it looks for yet, and is read again too.
  const patiently = async <T>(read: () => Promise<T | undefined>, pace: ReceiptWait = wait): Promise<T | undefined> => {
    for (let tries = 0; tries < pace.tries; tries += 1) {
      if (tries > 0) await pause(pace.gapMs)
      try {
        const answer = await read()
        if (answer !== undefined) return answer
      } catch {
        // Read again after the gap.
      }
    }
    return undefined
  }

  const receiptOf = (hash: Hex) => patiently(() => reader.getTransactionReceipt({ hash }))

  // One look for the gift made under a key, undefined while the key reads as unused or the walk does not reach it.
  const lookByKey = async (expect: ReadBackExpect, firstId: bigint): Promise<ReadBack | undefined> => {
    if (!(await reader.readContract({ ...about, functionName: 'keyUsed', args: [expect.keyAddress] }))) return undefined
    const found = await findGiftByKey(vault, expect.keyAddress, expect.payer, firstId, {
      nextGiftId: () => reader.readContract({ ...about, functionName: 'nextGiftId' }),
      giftAt: async (_vault, id) => {
        const gift = named(await rawGift(id))
        return gift.state === 'None' ? null : gift
      },
    })
    if (found === null) return undefined
    const { giftId, gift } = found
    // The vault refuses on chain any purchase that brings less than minStockOut, so a gift its own record holds under
    // this payer and key was bought at no less than the agreed minimum, and the record is proof enough without
    // GiftBought. Its amount is in the same raw token units as GiftBought.received, and sits under it by less than one
    // unit per person when the purchase did not split evenly (live Base gift 4: 1,317,833 received, kept as
    // 2 x 658,916 = 1,317,832). That is harmless: the page shows the gift's own record.
    if (gift.state !== 'Open' || !same(gift.token, expect.token) || gift.amountPerSlot <= 0n) return 'gift_disagrees'
    return { giftId, received: gift.amountPerSlot * BigInt(gift.slots) }
  }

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
    giftByKey: async (expect, firstId) => (await patiently(() => lookByKey(expect, firstId), keyWait)) ?? 'not_seen',
  }
}
