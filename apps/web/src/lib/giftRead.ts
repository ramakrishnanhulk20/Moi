import { giftVaultAbi } from '@moi/base/abi/giftVault'
import type { GiftRoute } from '@moi/base/link'
import { GiftState, type Gift } from '@moi/base/vault'
import { createPublicClient, erc20Abi, http, isAddressEqual, parseEventLogs, type Address, type Hex, type PublicClient } from 'viem'
import { base, baseSepolia } from 'viem/chains'
import type { ChainBlock } from './buyRecovery.ts'
import { VAULTS } from './vaults.ts'

// The gift pages read the chain straight from the browser, with the vault's own ABI. Nothing here goes through
// Moi's server, so a gift's page tells the truth even if the server is down.

const NETWORKS = { 8453: base, 84532: baseSepolia } as const

/** A gift as its page needs it: the vault's record, the reads that go with it, and the chain's own clock. */
export type GiftSnapshot = Readonly<{
  vault: Address
  gift: Gift
  slotsLeft: number
  /** One slot as the token itself counts shares, in the token's smallest unit; null if the token would not say. */
  sharesPerSlot: bigint | null
  /** False when the token has since blocked the sender, which stops a claim. */
  senderAllowed: boolean
  token: Readonly<{ name: string | null; symbol: string | null; decimals: number | null }>
  chainNow: bigint
}>

export type GiftReadResult = Readonly<{ kind: 'gift'; snapshot: GiftSnapshot }> | Readonly<{ kind: 'no_vault' }> | Readonly<{ kind: 'unreachable' }>

const clients = new Map<number, PublicClient>()

function clientFor(chainId: keyof typeof NETWORKS): PublicClient {
  let client = clients.get(chainId)
  if (client === undefined) {
    // One HTTP request carries every read of a page load.
    client = createPublicClient({ chain: NETWORKS[chainId], transport: http(), batch: { multicall: true } }) as PublicClient
    clients.set(chainId, client)
  }
  return client
}

/** The page's reader for a chain, or undefined for a chain it does not read. One per chain, shared by every read. */
export function readerFor(chainId: number): PublicClient | undefined {
  return chainId in NETWORKS ? clientFor(chainId as keyof typeof NETWORKS) : undefined
}

/** The vault for a link's chain, or undefined while Moi has no vault there. */
export function vaultFor(chainId: number): Address | undefined {
  return VAULTS.find((vault) => vault.chainId === chainId)?.address
}

/**
 * Reads everything a gift's page shows, as of one block. 'no_vault' means Moi is not on that chain yet, and
 * 'unreachable' that the chain did not answer; neither is ever shown as "no such gift".
 */
export async function readGiftSnapshot(route: GiftRoute): Promise<GiftReadResult> {
  const vault = vaultFor(route.chainId)
  if (vault === undefined) return { kind: 'no_vault' }
  const client = clientFor(route.chainId)
  try {
    const block = await client.getBlock({ blockTag: 'latest' })
    const at = { blockNumber: block.number }
    const about = { address: vault, abi: giftVaultAbi, args: [route.giftId] } as const
    const gift: Gift = await client.readContract({ ...about, functionName: 'getGift', ...at })
    const nothing = { name: null, symbol: null, decimals: null }
    if (gift.state === GiftState.None) {
      return { kind: 'gift', snapshot: { vault, gift, slotsLeft: 0, sharesPerSlot: null, senderAllowed: true, token: nothing, chainNow: block.timestamp } }
    }
    const token = { address: gift.token, abi: erc20Abi } as const
    const [slotsLeft, shares, senderAllowed, name, symbol, decimals] = await client.multicall({
      ...at,
      allowFailure: true,
      contracts: [
        { ...about, functionName: 'slotsLeft' },
        { ...about, functionName: 'giftSharesPerSlot' },
        { ...about, functionName: 'senderAllowed' },
        { ...token, functionName: 'name' },
        { ...token, functionName: 'symbol' },
        { ...token, functionName: 'decimals' },
      ],
    })
    return {
      kind: 'gift',
      snapshot: {
        vault,
        gift,
        slotsLeft: slotsLeft.status === 'success' ? slotsLeft.result : 0,
        sharesPerSlot: shares.status === 'success' ? shares.result : null,
        senderAllowed: senderAllowed.status === 'success' ? senderAllowed.result : true,
        token: {
          name: name.status === 'success' ? name.result : null,
          symbol: symbol.status === 'success' ? symbol.result : null,
          decimals: decimals.status === 'success' ? decimals.result : null,
        },
        chainNow: block.timestamp,
      },
    }
  } catch {
    return { kind: 'unreachable' }
  }
}

// How long the page waits for the chain to show a claim Moi says it sent. The server has already seen it mined,
// so this only covers the browser's own node catching up.
const CONFIRM_TIMEOUT_MS = 45_000

/**
 * Whether a claim really landed: the vault's GiftClaimed event for this gift and this wallet, in the mined
 * transaction. "It's yours" is said on this and nothing weaker, such as a reply from a server.
 */
export async function confirmClaim(route: GiftRoute, hash: Hex, recipient: Address): Promise<'landed' | 'not_found' | 'unreachable'> {
  const vault = vaultFor(route.chainId)
  if (vault === undefined || !(route.chainId in NETWORKS)) return 'unreachable'
  try {
    const receipt = await clientFor(route.chainId).waitForTransactionReceipt({ hash, timeout: CONFIRM_TIMEOUT_MS, pollingInterval: 1_500 })
    if (receipt.status !== 'success') return 'not_found'
    const claimed = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftClaimed', logs: receipt.logs }).some(
      (log) => isAddressEqual(log.address, vault) && log.args.giftId === route.giftId && isAddressEqual(log.args.recipient, recipient),
    )
    return claimed ? 'landed' : 'not_found'
  } catch {
    return 'unreachable'
  }
}

/**
 * The chain's latest block, its number and its time in seconds, from one getBlock call on `reader` (the page's
 * reader for the chain unless a test hands another), so a read pinned to that number is judged against that same
 * block's time. Undefined when there is no reader or the chain does not answer.
 */
export async function latestBlock(chainId: number, reader: Pick<PublicClient, 'getBlock'> | undefined = readerFor(chainId)): Promise<ChainBlock | undefined> {
  if (reader === undefined) return undefined
  try {
    const { number, timestamp } = await reader.getBlock({ blockTag: 'latest' })
    return { number, timestamp }
  } catch {
    return undefined
  }
}

/** The chain's own clock, in seconds: the time of its latest block. Undefined when the chain does not answer. */
export async function chainTime(chainId: number): Promise<bigint | undefined> {
  if (!(chainId in NETWORKS)) return undefined
  try {
    return (await clientFor(chainId as keyof typeof NETWORKS).getBlock({ blockTag: 'latest' })).timestamp
  } catch {
    return undefined
  }
}
