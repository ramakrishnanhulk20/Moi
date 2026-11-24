import { giftVaultAbi } from '@moi/base/abi/giftVault'
import { GiftState, type Gift } from '@moi/base/vault'
import { BaseError, decodeErrorResult, erc20Abi, isAddressEqual, parseAbi, parseEventLogs, type Address, type Hex, type Log } from 'viem'
import { readerFor } from './giftRead.ts'

// What the send page reads from the chain while a gift is being made, and afterwards to find a gift whose
// making was cut short. All of it is read straight from the vault, never from Moi's server.

// A stock token says for itself how many shares an amount is, splits and dividends included.
const shareCountAbi = parseAbi(['function toUIAmount(uint256 amount) view returns (uint256)'])

const RECEIPT_WAIT_MS = 120_000
const READ_BACK_TRIES = 10
const READ_BACK_GAP_MS = 1_500
const WALK_PAGE = 100n
const WALK_MOST = 2_000n

/** A gift found on the chain, with the vault's record of it. */
export type FoundGift = Readonly<{ giftId: bigint; gift: Gift }>

/** What became of a transaction: mined and worked, mined and undone, or not seen in time. */
export type Mined =
  | Readonly<{ status: 'success'; logs: readonly Log[]; blockNumber: bigint }>
  | Readonly<{ status: 'reverted'; blockNumber: bigint }>
  | Readonly<{ status: 'unknown' }>

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** The id the vault will give its next gift. Throws when the chain does not answer. */
export async function readNextGiftId(chainId: number, vault: Address): Promise<bigint> {
  const client = readerFor(chainId)
  if (client === undefined) throw new Error('No reader for this chain.')
  return client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'nextGiftId' })
}

const isOurs = (gift: Gift, keyAddress: Address, sender: Address) =>
  gift.state !== GiftState.None && isAddressEqual(gift.claimKey, keyAddress) && isAddressEqual(gift.sender, sender)

/**
 * Looks for the gift a key made. The vault itself says whether the key was ever used; if it was, the gifts from
 * `firstId` on are read, newest first, until the one with this key and this sender turns up. 'unused' means no
 * gift exists for the key. 'unreadable' means the chain did not answer, or the key was used and the gift was
 * not among the ones read: the caller must not treat either as "no gift".
 */
export async function findGiftByKey(chainId: number, vault: Address, keyAddress: Address, sender: Address, firstId: bigint): Promise<FoundGift | 'unused' | 'unreadable'> {
  const client = readerFor(chainId)
  if (client === undefined) return 'unreadable'
  try {
    const about = { address: vault, abi: giftVaultAbi } as const
    const [used, next] = await Promise.all([
      client.readContract({ ...about, functionName: 'claimKeyUsed', args: [keyAddress] }),
      client.readContract({ ...about, functionName: 'nextGiftId' }),
    ])
    if (!used) return 'unused'
    const lowest = firstId < 1n ? 1n : firstId
    for (let top = next - 1n, read = 0n; top >= lowest && read < WALK_MOST; top -= WALK_PAGE, read += WALK_PAGE) {
      const ids: bigint[] = []
      for (let id = top; id >= lowest && id > top - WALK_PAGE; id -= 1n) ids.push(id)
      const gifts = await client.multicall({ allowFailure: true, contracts: ids.map((id) => ({ ...about, functionName: 'getGift', args: [id] }) as const) })
      for (const [index, reply] of gifts.entries()) {
        const giftId = ids[index]
        if (giftId !== undefined && reply.status === 'success' && isOurs(reply.result as Gift, keyAddress, sender)) return { giftId, gift: reply.result as Gift }
      }
    }
    return 'unreadable'
  } catch {
    return 'unreadable'
  }
}

/** The gift a mined transaction made, from the vault's own GiftCreated event for this sender and this key. */
export function giftIdFromLogs(logs: readonly Log[], vault: Address, sender: Address, keyAddress: Address): bigint | undefined {
  try {
    return parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftCreated', logs: logs as Log[] }).find(
      (log) => isAddressEqual(log.address, vault) && isAddressEqual(log.args.sender, sender) && isAddressEqual(log.args.claimKey, keyAddress),
    )?.args.giftId
  } catch {
    return undefined
  }
}

/**
 * Reads a new gift back from the vault: open, made by this sender, with this key. The link is shown only after
 * this. The page's node can be a block behind the one that mined the gift, so it looks several times before
 * giving up; undefined then means "not seen yet", and the saved key stays for a later look.
 */
export async function readBackGift(chainId: number, vault: Address, keyAddress: Address, sender: Address, firstId: bigint, hint?: bigint): Promise<FoundGift | undefined> {
  const client = readerFor(chainId)
  if (client === undefined) return undefined
  for (let tries = 0; tries < READ_BACK_TRIES; tries += 1) {
    if (tries > 0) await pause(READ_BACK_GAP_MS)
    if (hint !== undefined) {
      try {
        const gift: Gift = await client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'getGift', args: [hint] })
        if (isOurs(gift, keyAddress, sender)) return { giftId: hint, gift }
      } catch {
        // Looked for again below, by its key.
      }
    }
    const found = await findGiftByKey(chainId, vault, keyAddress, sender, firstId)
    if (found !== 'unused' && found !== 'unreadable') return found
  }
  return undefined
}

/** Waits for a transaction to be mined. 'unknown' when it was not seen within two minutes. */
export async function waitMined(chainId: number, hash: Hex): Promise<Mined> {
  const client = readerFor(chainId)
  if (client === undefined) return { status: 'unknown' }
  try {
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_WAIT_MS, pollingInterval: 1_500 })
    return receipt.status === 'success' ? { status: 'success', logs: receipt.logs, blockNumber: receipt.blockNumber } : { status: 'reverted', blockNumber: receipt.blockNumber }
  } catch {
    return { status: 'unknown' }
  }
}

/** How much of a token a wallet holds, in the token's smallest unit. Undefined when the chain does not answer. */
export async function readTokenBalance(chainId: number, token: Address, owner: Address): Promise<bigint | undefined> {
  try {
    return await readerFor(chainId)?.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] })
  } catch {
    return undefined
  }
}

/**
 * Each amount as the token itself counts shares, in the same order. Undefined when the chain does not answer or
 * the token would not say, and then no share count is shown at all.
 */
export async function readShareCounts(chainId: number, token: Address, amounts: readonly bigint[]): Promise<bigint[] | undefined> {
  const client = readerFor(chainId)
  if (client === undefined) return undefined
  try {
    const counts = await client.multicall({
      allowFailure: false,
      contracts: amounts.map((amount) => ({ address: token, abi: shareCountAbi, functionName: 'toUIAmount', args: [amount] }) as const),
    })
    return [...counts]
  } catch {
    return undefined
  }
}

/**
 * Why the vault undid a call, as the name of its own error, or undefined when that cannot be told. The call is
 * run again, unsent, on the block it failed in. Only the name leaves this function: the page has its own words
 * for each one and never shows what a node or a wallet wrote.
 */
export async function revertName(chainId: number, from: Address, call: Readonly<{ to: Address; data: Hex }>, blockNumber: bigint): Promise<string | undefined> {
  const client = readerFor(chainId)
  if (client === undefined) return undefined
  try {
    await client.call({ account: from, to: call.to, data: call.data, blockNumber })
    return undefined
  } catch (error) {
    if (!(error instanceof BaseError)) return undefined
    const inner = error.walk() as { data?: unknown }
    const data = typeof inner.data === 'object' && inner.data !== null ? (inner.data as { data?: unknown }).data : inner.data
    if (typeof data !== 'string' || !data.startsWith('0x')) return undefined
    try {
      return decodeErrorResult({ abi: giftVaultAbi, data: data as Hex }).errorName
    } catch {
      return undefined
    }
  }
}
