import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { parseAddress } from '@moi/escrow/registry'
import { giftState, type GiftState } from '@moi/escrow/state'
import { BNB_USDT, PERMIT2 } from '@moi/escrow/typedData'
import { erc20Abi, parseAbi, parseEventLogs, toHex, type Address, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { bnbReader } from './bnbChain.ts'
import type { BuyRecoveryReads, ChainBlock } from './buyRecovery.ts'

// What the BNB Chain send engine reads from the chain, always through Moi's own reader and never through the
// sender's wallet: a wallet's node can say anything. A wallet's or the relayer's report that a purchase landed is a
// lead; readBack decides, from the receipt and the vault's own record.

const CHAIN_ID = 56
const BSC_USD = parseAddress(BNB_USDT) as Address
const PERMIT2_ADDRESS = parseAddress(PERMIT2) as Address
/** How long a purchase or an approval is waited for once its hash is known. */
export const RECEIPT_WAIT_MS = 120_000
const POLL_MS = 1_500
// Tries at reading a just-made gift, POLL_MS apart: about 12 s for a node a few blocks behind.
const GIFT_READ_TRIES = 8
// A random 256-bit nonce is taken this many times before giving up; one used in 2^256 makes a second try a formality.
const NONCE_TRIES = 4

const permit2NonceAbi = parseAbi(['function nonceBitmap(address owner, uint256 wordPos) view returns (uint256)'])

/** A version 3 gift as the vault's getGift answers it, with its state named. */
export type BnbGift = Readonly<{
  sender: Address
  token: Address
  claimKey: Address
  amountPerSlot: bigint
  slots: number
  claimed: number
  expiry: bigint
  state: GiftState<'v3'>
}>

/** What became of a transaction: mined and worked, mined and undone, or not seen in time. */
export type BnbMined = Readonly<{ status: 'success' }> | Readonly<{ status: 'reverted' }> | Readonly<{ status: 'unknown' }>

/** What the page expects a purchase to have made. `claimKey` is the key's address. */
export type BnbReadBackExpect = Readonly<{
  vault: Address
  payer: Address
  claimKey: Address
  token: Address
  slots: number
  amountIn: bigint
  minStockOut: bigint
}>

/**
 * 'found': the receipt and the vault agree on this gift; `received` is the stock bought and `perSlot` what each
 * person gets. 'reverted': mined and undone, so no gift. 'not_found': mined, but not this gift as asked. 'unknown': not
 * seen in time, or the chain did not answer.
 */
export type BnbReadBack =
  | Readonly<{ kind: 'found'; giftId: bigint; amountIn: bigint; received: bigint; perSlot: bigint }>
  | Readonly<{ kind: 'reverted' }>
  | Readonly<{ kind: 'not_found' }>
  | Readonly<{ kind: 'unknown' }>

/** Every read throws when the chain does not answer, except mined and readBack, which answer 'unknown'. */
export type BnbBuyChain = Readonly<{
  /** The latest block's time, in seconds. */
  chainTime: () => Promise<bigint>
  nextGiftId: (vault: Address) => Promise<bigint>
  keyUsed: (vault: Address, key: Address) => Promise<boolean>
  /** Null when the vault has no gift with this id. */
  getGift: (vault: Address, id: bigint) => Promise<BnbGift | null>
  bscUsdBalance: (owner: Address) => Promise<bigint>
  bnbBalance: (owner: Address) => Promise<bigint>
  /** The BSC-USD `owner` lets Permit2 move. */
  permit2Allowance: (owner: Address) => Promise<bigint>
  /** A random Permit2 nonce `owner` has not used, by Permit2's own nonceBitmap. */
  freshPermit2Nonce: (owner: Address) => Promise<bigint>
  mined: (hash: Hex) => Promise<BnbMined>
  readBack: (hash: Hex, expect: BnbReadBackExpect) => Promise<BnbReadBack>
  /** The same reads in the shape buyRecovery takes, for a saved key whose making did not finish; keyUsed is read at the block it is given. */
  recovery: BuyRecoveryReads
}>

export type BnbBuyChainOptions = Readonly<{ receiptWaitMs?: number; pollMs?: number; random?: () => bigint }>

/**
 * BNB Chain's latest block, its number and its time in seconds, from one getBlock call on `reader`, so a read
 * pinned to that number is judged against that same block's time. Throws when the chain does not answer.
 */
export async function bnbLatestBlock(reader: Pick<PublicClient, 'getBlock'> = bnbReader()): Promise<ChainBlock> {
  const { number, timestamp } = await reader.getBlock({ blockTag: 'latest' })
  return { number, timestamp }
}

function randomNonce(): bigint {
  return BigInt(toHex(globalThis.crypto.getRandomValues(new Uint8Array(32))))
}

const same = (a: unknown, b: Address): boolean => parseAddress(a) === parseAddress(b)

/**
 * The reads on `reader`, Moi's own BNB Chain node unless a test hands in another. Throws at once for a reader that is
 * not on chain 56.
 */
export function bnbBuyChain(reader: PublicClient = bnbReader(), options: BnbBuyChainOptions = {}): BnbBuyChain {
  if (reader.chain?.id !== CHAIN_ID) throw new Error('The BNB Chain reader is on another chain.')
  const random = options.random ?? randomNonce
  const vaultRead = (vault: Address) => ({ address: vault, abi: bStockGiftVaultAbi }) as const

  const getGift = async (vault: Address, id: bigint, blockNumber?: bigint): Promise<BnbGift | null> => {
    const gift = await reader.readContract({ ...vaultRead(vault), functionName: 'getGift', args: [id], ...(blockNumber === undefined ? {} : { blockNumber }) })
    const state = giftState('v3', gift.state)
    if (state === 'None') return null
    return {
      sender: gift.sender,
      token: gift.token,
      claimKey: gift.claimKey,
      amountPerSlot: gift.amountPerSlot,
      slots: gift.slots,
      claimed: gift.claimed,
      expiry: gift.expiry,
      state,
    }
  }

  const receipt = async (hash: Hex): Promise<TransactionReceipt | null> => {
    try {
      return await reader.waitForTransactionReceipt({ hash, timeout: options.receiptWaitMs ?? RECEIPT_WAIT_MS, pollingInterval: options.pollMs ?? POLL_MS })
    } catch {
      return null
    }
  }

  // The receipt, the events and the vault's record must all name the same gift for this payer, key and stock.
  const readBack = async (hash: Hex, expect: BnbReadBackExpect): Promise<BnbReadBack> => {
    const mined = await receipt(hash)
    if (mined === null) return { kind: 'unknown' }
    if (mined.status !== 'success') return { kind: 'reverted' }
    const fromVault = mined.logs.filter((log) => same(log.address, expect.vault))
    let created
    let bought
    try {
      created = parseEventLogs({ abi: bStockGiftVaultAbi, eventName: 'GiftCreated', logs: fromVault, strict: true }).filter(
        (event) => same(event.args.sender, expect.payer) && same(event.args.claimKey, expect.claimKey) && same(event.args.token, expect.token),
      )
      bought = parseEventLogs({ abi: bStockGiftVaultAbi, eventName: 'GiftBought', logs: fromVault, strict: true })
    } catch {
      return { kind: 'not_found' }
    }
    const [made] = created
    if (created.length !== 1 || made === undefined) return { kind: 'not_found' }
    const { giftId, slots, amountPerSlot } = made.args
    const paid = bought.filter((event) => event.args.giftId === giftId && same(event.args.payer, expect.payer))
    const [purchase] = paid
    if (paid.length !== 1 || purchase === undefined) return { kind: 'not_found' }
    const { amountIn, received } = purchase.args
    if (amountIn > expect.amountIn || received < expect.minStockOut || slots !== expect.slots || amountPerSlot * BigInt(slots) > received) return { kind: 'not_found' }
    // Read at the purchase's own block, a few times: a node behind the one that served the receipt has no such block
    // yet, and giving up on the first try would show a stop for a gift that landed.
    let gift: BnbGift | null | undefined
    for (let tries = 0; tries < GIFT_READ_TRIES && gift === undefined; tries += 1) {
      if (tries > 0) await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? POLL_MS))
      try {
        gift = await getGift(expect.vault, giftId, mined.blockNumber)
      } catch {
        gift = undefined
      }
    }
    if (gift === undefined) return { kind: 'unknown' }
    const agrees =
      gift !== null &&
      gift.state === 'Open' &&
      same(gift.sender, expect.payer) &&
      same(gift.claimKey, expect.claimKey) &&
      same(gift.token, expect.token) &&
      gift.slots === expect.slots &&
      gift.amountPerSlot === amountPerSlot
    return agrees ? { kind: 'found', giftId, amountIn, received, perSlot: amountPerSlot } : { kind: 'not_found' }
  }

  const chain: Omit<BnbBuyChain, 'recovery'> = {
    chainTime: async () => (await reader.getBlock({ blockTag: 'latest' })).timestamp,
    nextGiftId: (vault) => reader.readContract({ ...vaultRead(vault), functionName: 'nextGiftId' }),
    keyUsed: (vault, key) => reader.readContract({ ...vaultRead(vault), functionName: 'keyUsed', args: [key] }),
    getGift,
    bscUsdBalance: (owner) => reader.readContract({ address: BSC_USD, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
    bnbBalance: (owner) => reader.getBalance({ address: owner }),
    permit2Allowance: (owner) => reader.readContract({ address: BSC_USD, abi: erc20Abi, functionName: 'allowance', args: [owner, PERMIT2_ADDRESS] }),
    freshPermit2Nonce: async (owner) => {
      for (let attempt = 0; attempt < NONCE_TRIES; attempt += 1) {
        const nonce = random()
        const bitmap = await reader.readContract({ address: PERMIT2_ADDRESS, abi: permit2NonceAbi, functionName: 'nonceBitmap', args: [owner, nonce >> 8n] })
        if (((bitmap >> (nonce & 0xffn)) & 1n) === 0n) return nonce
      }
      throw new Error('Every Permit2 nonce tried was already used.')
    },
    mined: async (hash) => {
      const mined = await receipt(hash)
      if (mined === null) return { status: 'unknown' }
      return mined.status === 'success' ? { status: 'success' } : { status: 'reverted' }
    },
    readBack,
  }
  return {
    ...chain,
    recovery: {
      keyUsed: (vault, key, blockNumber) => reader.readContract({ ...vaultRead(vault), functionName: 'keyUsed', args: [key], blockNumber }),
      nextGiftId: chain.nextGiftId,
      giftAt: async (vault, id) => {
        const gift = await getGift(vault, id)
        return gift === null ? null : { sender: gift.sender, claimKey: gift.claimKey }
      },
    },
  }
}
