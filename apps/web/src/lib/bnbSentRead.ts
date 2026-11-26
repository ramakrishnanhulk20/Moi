import { giftVaultAbi } from '@moi/bnb/generated/giftVaultAbi'
import { decodeVaultError, type Gift as BnbGift, type GiftState as BnbGiftState } from '@moi/bnb/vault'
import { getAddress, type Address, type Hex, type PublicClient } from 'viem'
import { BNB_VAULT, bnbReader } from './bnbChain.ts'

// What the list of sent gifts reads from BNB Chain: every gift's own record from the BNB vault, in one request.
// The BNB vault numbers its gift states differently from Base's, so Base's names are never used on this side.

// Index order is the Solidity enum order in the BNB GiftVault.State: Refunded is 3 here, where Base's vault puts
// Declined at 3 and Refunded at 5.
const STATES: readonly BnbGiftState[] = ['None', 'Open', 'Claimed', 'Refunded']

// Two minutes, the wait the Base take-back gives a transaction before the page says it has not heard back.
const RECEIPT_WAIT_MS = 120_000

/** The BNB vault's state for the number it returned, or undefined for a number this page does not know. */
export function bnbStateOf(raw: unknown): BnbGiftState | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) ? STATES[raw] : undefined
}

/** The gifts of BNB Chain, by gift id, with the chain's clock at the block they were read at. */
export type BnbSentReadings = Readonly<{ vault: Address; chainNow: bigint; byId: ReadonlyMap<string, BnbGift> }>

/** The parts of a BNB Chain reader this file uses, so a test can hand in a stand-in. */
export type BnbSentReader = Pick<PublicClient, 'getBlock' | 'multicall'>

/**
 * Reads the gifts named from the BNB vault with getGift, all as of one block. Undefined when the chain did not
 * answer. A gift whose own read failed, or whose state is a number this page does not know, is left out of the
 * map, and the page says it could not check that one: an unknown state is never read as open.
 */
export async function readBnbSentGifts(giftIds: readonly bigint[], reader: BnbSentReader = bnbReader(), vault: Address = BNB_VAULT): Promise<BnbSentReadings | undefined> {
  try {
    const block = await reader.getBlock({ blockTag: 'latest' })
    const replies = await reader.multicall({
      blockNumber: block.number,
      allowFailure: true,
      contracts: giftIds.map((id) => ({ address: vault, abi: giftVaultAbi, functionName: 'getGift', args: [id] }) as const),
    })
    const byId = new Map<string, BnbGift>()
    for (const [index, id] of giftIds.entries()) {
      const reply = replies[index]
      if (reply?.status !== 'success') continue
      const raw = reply.result
      const state = bnbStateOf(raw.state)
      if (state === undefined) continue
      byId.set(id.toString(), {
        token: getAddress(raw.token),
        sender: getAddress(raw.sender),
        claimKey: getAddress(raw.claimKey),
        expiry: BigInt(raw.expiry),
        state,
        amount: raw.amount,
        sealedNote: raw.sealedNote,
      })
    }
    return { vault, chainNow: block.timestamp, byId }
  } catch {
    return undefined
  }
}

/** How a transaction ended: mined and fine, mined and undone, or not seen within two minutes. */
export type BnbMined = Readonly<{ status: 'success' }> | Readonly<{ status: 'reverted'; blockNumber: bigint }> | Readonly<{ status: 'unknown' }>

/** Waits for a transaction on BNB Chain to be mined. 'unknown' when it was not seen within two minutes. */
export async function waitBnbMined(hash: Hex, reader: Pick<PublicClient, 'waitForTransactionReceipt'> = bnbReader()): Promise<BnbMined> {
  try {
    const receipt = await reader.waitForTransactionReceipt({ hash, timeout: RECEIPT_WAIT_MS, pollingInterval: 1_500 })
    return receipt.status === 'success' ? { status: 'success' } : { status: 'reverted', blockNumber: receipt.blockNumber }
  } catch {
    return { status: 'unknown' }
  }
}

/**
 * Why the BNB vault undid a call, as the name of its own error, or undefined when that cannot be told. The call
 * is run again, unsent, on the block it failed in. Only the name leaves this function.
 */
export async function bnbRevertName(from: Address, call: Readonly<{ to: Address; data: Hex }>, blockNumber: bigint, reader: Pick<PublicClient, 'call'> = bnbReader()): Promise<string | undefined> {
  try {
    await reader.call({ account: from, to: call.to, data: call.data, blockNumber })
    return undefined
  } catch (error) {
    return decodeVaultError(error) ?? undefined
  }
}
