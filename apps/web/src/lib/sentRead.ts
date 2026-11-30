import { giftVaultAbi } from '@moi/base/abi/giftVault'
import type { Gift } from '@moi/base/vault'
import { erc20Abi, type Address, type PublicClient } from 'viem'
import { BNB_CHAIN_ID, bnbReader } from './bnbChain.ts'
import { readBnbSentGifts, type BnbSentReadings } from './bnbSentRead.ts'
import { readerFor, vaultFor } from './giftRead.ts'
import type { OldBnbGifts } from './oldBnbGifts.ts'
import { sentGiftKey, type FinalState, type MakingGift, type SentGift } from './sentGifts.ts'
import { bnbFinalOf, finalOf, vaultFinalOf } from './takeBack.ts'
import { readVaultGift, type VaultChainId, type VaultGiftSnapshot, type VaultReader } from './vaultGiftRead.ts'
import { vaultByAddress } from './vaults.ts'

// What the list of sent gifts reads from the chain: every gift's own record, a few requests per vault. Two vaults
// share a chain id on Base and on BNB Chain, so gifts are read vault by vault, each vault with its own ABI, and a
// reading only ever speaks for gifts of the vault it came from. The list says nothing about a gift from memory; the
// vault is asked each time the page is opened.

/** One sent gift as the vault holds it now. */
export type SentReading = Readonly<{
  gift: Gift
  /** One person's part as the token itself counts shares, or null if the token would not say. */
  sharesPerSlot: bigint | null
  /** How many decimal places the token counts in, or null if it would not say. */
  decimals: number | null
}>

/** The gifts of one chain, by gift id, with that chain's clock at the block they were read at. */
export type SentReadings = Readonly<{ vault: Address; chainNow: bigint; byId: ReadonlyMap<string, SentReading> }>

/**
 * Reads the gifts named, all as of one block. Undefined when Moi has no vault on the chain or the chain did not
 * answer. A gift whose own read failed is left out of the map, and the page says it could not check that one.
 * `reader` is for tests; the page always reads through its own reader for the chain.
 */
export async function readSentGifts(chainId: number, giftIds: readonly bigint[], reader?: Pick<PublicClient, 'getBlock' | 'multicall'>): Promise<SentReadings | undefined> {
  const vault = vaultFor(chainId)
  const client = reader ?? readerFor(chainId)
  if (vault === undefined || client === undefined) return undefined
  try {
    const block = await client.getBlock({ blockTag: 'latest' })
    const at = { blockNumber: block.number }
    const about = { address: vault, abi: giftVaultAbi } as const
    const [gifts, shares] = await Promise.all([
      client.multicall({ ...at, allowFailure: true, contracts: giftIds.map((id) => ({ ...about, functionName: 'getGift', args: [id] }) as const) }),
      client.multicall({ ...at, allowFailure: true, contracts: giftIds.map((id) => ({ ...about, functionName: 'giftSharesPerSlot', args: [id] }) as const) }),
    ])
    const tokens = [...new Set(gifts.flatMap((reply) => (reply.status === 'success' ? [(reply.result as Gift).token.toLowerCase()] : [])))] as Address[]
    const places = await client.multicall({ ...at, allowFailure: true, contracts: tokens.map((token) => ({ address: token, abi: erc20Abi, functionName: 'decimals' }) as const) })
    const decimalsOf = new Map(tokens.map((token, index) => [token, places[index]?.status === 'success' ? (places[index].result as number) : null]))
    const byId = new Map<string, SentReading>()
    for (const [index, id] of giftIds.entries()) {
      const reply = gifts[index]
      if (reply?.status !== 'success') continue
      const gift = reply.result as Gift
      const count = shares[index]
      byId.set(id.toString(), {
        gift,
        sharesPerSlot: count?.status === 'success' ? (count.result as bigint) : null,
        decimals: decimalsOf.get(gift.token.toLowerCase() as Address) ?? null,
      })
    }
    return { vault, chainNow: block.timestamp, byId }
  } catch {
    return undefined
  }
}

/** The gifts of one version 3 vault, by gift id, every one read at the same block on Moi's own reader for the chain. */
export type VaultSentReadings = Readonly<{
  chainId: VaultChainId
  vault: Address
  blockNumber: bigint
  /** The chain's own clock at that block, in seconds. */
  chainNow: bigint
  byId: ReadonlyMap<string, VaultGiftSnapshot>
}>

/**
 * What one vault answered, tagged with the vault's own kind so a row never reads one with another's words: 'base'
 * and 'bnb' for the first vault on each chain, 'v3' for a version 3 vault on either.
 */
export type ChainReading =
  | Readonly<{ chain: 'base'; readings: SentReadings }>
  | Readonly<{ chain: 'bnb'; readings: BnbSentReadings }>
  | Readonly<{ chain: 'v3'; readings: VaultSentReadings }>

type Block = Awaited<ReturnType<VaultReader['getBlock']>>
type Held = Readonly<{ contracts: readonly unknown[]; settle: (replies: readonly unknown[]) => void; fail: (error: unknown) => void }>

// readVaultGift reads one gift at a time and asks for the latest block itself. Handing it this reader pins every read
// of one vault to the same block, so no two rows of one vault disagree about the time, and holds each multicall until
// the current turn of the page ends so one request carries them all: fifty gifts cost the node a few requests, not a
// hundred. A request this reader was not built for goes straight through. Every held read settles, even when the
// reader throws before it returns a promise, so no gift's read can wait forever.
function atOneBlock(client: VaultReader, block: Block): VaultReader {
  let held: Held[] = []
  const flush = () => {
    const batch = held
    held = []
    const contracts = batch.flatMap((one) => one.contracts)
    Promise.resolve()
      .then(() => client.multicall({ blockNumber: block.number, allowFailure: true, contracts } as never))
      .then(
        (replies: readonly unknown[]) => {
          let from = 0
          for (const one of batch) {
            one.settle(replies.slice(from, from + one.contracts.length))
            from += one.contracts.length
          }
        },
        (error: unknown) => {
          for (const one of batch) one.fail(error)
        },
      )
  }
  const multicall = (request: Readonly<{ blockNumber?: unknown; allowFailure?: unknown; contracts: readonly unknown[] }>) => {
    if (request.blockNumber !== block.number || request.allowFailure !== true) return client.multicall(request as never)
    return new Promise<readonly unknown[]>((settle, fail) => {
      if (held.length === 0) setTimeout(flush, 0)
      held.push({ contracts: request.contracts, settle, fail })
    })
  }
  return { ...client, getBlock: (() => Promise.resolve(block)) as VaultReader['getBlock'], multicall: multicall as unknown as VaultReader['multicall'] }
}

function moiReaderFor(chainId: VaultChainId): VaultReader | undefined {
  return chainId === BNB_CHAIN_ID ? bnbReader() : readerFor(chainId)
}

/**
 * Reads the gifts named from version 3 vault `vault` on `chainId` through readVaultGift, every one at the same latest
 * block on Moi's own reader for the chain (`reader` is for tests), never a wallet's node. A gift whose read failed,
 * or came back as something the vault could not hold, is left out of the map, and the page says it could not check
 * that one. Undefined when the vault is not one of Moi's version 3 vaults there, or the chain did not answer: the
 * block could not be read, or no gift could be read and at least one could not be reached. Never throws.
 */
export async function readVaultSentGifts(chainId: VaultChainId, vault: Address, giftIds: readonly bigint[], reader?: VaultReader): Promise<VaultSentReadings | undefined> {
  const record = vaultByAddress(chainId, vault)
  if (record === null || record.generation !== 'v3') return undefined
  try {
    const client = reader ?? moiReaderFor(chainId)
    if (client === undefined) return undefined
    const block = await client.getBlock({ blockTag: 'latest' })
    if (typeof block.number !== 'bigint' || typeof block.timestamp !== 'bigint') return undefined
    const pinned = atOneBlock(client, block)
    const reads = await Promise.all(giftIds.map((giftId) => readVaultGift(chainId, record.address, giftId, pinned)))
    const byId = new Map<string, VaultGiftSnapshot>()
    let unreached = 0
    for (const [index, giftId] of giftIds.entries()) {
      const read = reads[index]
      if (read?.kind === 'gift') byId.set(giftId.toString(), read.snapshot)
      else if (read?.kind !== 'not_a_gift') unreached += 1
    }
    if (byId.size === 0 && unreached > 0) return undefined
    return { chainId, vault: record.address, blockNumber: block.number, chainNow: block.timestamp, byId }
  } catch {
    return undefined
  }
}

/** Reads the gifts named from whichever vault `chainId` has: BNB Chain's own, or Base's. Undefined when the chain did not answer. */
export async function readSentGiftsOn(chainId: number, giftIds: readonly bigint[]): Promise<ChainReading | undefined> {
  if (chainId === BNB_CHAIN_ID) {
    const readings = await readBnbSentGifts(giftIds)
    return readings === undefined ? undefined : { chain: 'bnb', readings }
  }
  const readings = await readSentGifts(chainId, giftIds)
  return readings === undefined ? undefined : { chain: 'base', readings }
}

type Named = Readonly<{ chainId: number; vault?: string; giftId: string }>

/**
 * The vault a saved gift is read from, `<chainId>:<vault>`: its sentGiftKey without the gift id, so a gift with no
 * vault names its chain's first vault. Null when the gift names no vault Moi has, and then it is not read at all.
 */
export function sentVaultKey(gift: Named): string | null {
  const [chain = '', vault = ''] = sentGiftKey(gift).split(':')
  return vault === '' ? null : `${chain}:${vault}`
}

// The chain a reading came from: a version 3 reading names its own, the first BNB vault is only on BNB Chain, and
// the first Base vault is checked on the gift's own chain, where its address names exactly one of Moi's vaults.
const readingChain = (reading: ChainReading, gift: Named): number =>
  reading.chain === 'v3' ? reading.readings.chainId : reading.chain === 'bnb' ? BNB_CHAIN_ID : gift.chainId

/**
 * How a saved gift ended according to its vault's reading, or null while it can still change or could not be
 * read. A reading speaks only for gifts of the vault it was read from, by sentGiftKey, so gift 41 of one vault never
 * ends gift 41 of another. A gift is believed only when the vault's gift has the same sender: an id alone could be
 * someone else's.
 */
export function endedAccordingTo(gift: SentGift, reading: ChainReading | 'silent' | undefined): FinalState | null {
  if (reading === undefined || reading === 'silent') return null
  const mine = sentVaultKey(gift)
  if (mine === null || mine !== sentVaultKey({ chainId: readingChain(reading, gift), vault: reading.readings.vault, giftId: gift.giftId })) return null
  const sender = gift.sender.toLowerCase()
  if (reading.chain === 'bnb') {
    const found = reading.readings.byId.get(gift.giftId)
    return found === undefined || found.sender.toLowerCase() !== sender ? null : bnbFinalOf(found)
  }
  if (reading.chain === 'v3') {
    const found = reading.readings.byId.get(gift.giftId)
    return found === undefined || found.gift.sender.toLowerCase() !== sender ? null : vaultFinalOf(found.gift.state)
  }
  const found = reading.readings.byId.get(gift.giftId)
  return found === undefined || found.gift.sender.toLowerCase() !== sender ? null : finalOf(found.gift)
}

/** The saved gifts of one vault: the key sentVaultKey gives them, the chain, the vault checksummed, and their ids. */
export type SentVaultGroup = Readonly<{ key: string; chainId: number; vault: Address; giftIds: readonly bigint[] }>

const GIFT_ID = /^[1-9][0-9]{0,77}$/

/**
 * The saved gifts put into one group per vault, by sentVaultKey, each id once. A gift that names no vault Moi has,
 * or whose id is not a gift id, is in no group, so it is never read from a vault it does not belong to.
 */
export function groupSentByVault(gifts: readonly Named[]): SentVaultGroup[] {
  const groups = new Map<string, { chainId: number; vault: Address; ids: Map<string, bigint> }>()
  for (const gift of gifts) {
    const key = sentVaultKey(gift)
    if (key === null || !GIFT_ID.test(gift.giftId)) continue
    const group = groups.get(key) ?? { chainId: gift.chainId, vault: key.slice(key.indexOf(':') + 1) as Address, ids: new Map<string, bigint>() }
    group.ids.set(gift.giftId, BigInt(gift.giftId))
    groups.set(key, group)
  }
  return [...groups].map(([key, group]) => ({ key, chainId: group.chainId, vault: group.vault, giftIds: [...group.ids.values()] }))
}

/**
 * Reads one vault's gifts with that vault's own ABI: the first BNB vault and the first Base vault exactly as before,
 * a version 3 vault through readVaultSentGifts. Undefined when the vault is not one of Moi's on that chain or did not
 * answer. `reader` is for tests.
 */
export async function readSentVault(group: SentVaultGroup, reader?: VaultReader): Promise<ChainReading | undefined> {
  const record = vaultByAddress(group.chainId, group.vault)
  if (record === null) return undefined
  if (record.generation === 'v3') {
    if (record.chainId !== 8453 && record.chainId !== 56) return undefined
    const readings = await readVaultSentGifts(record.chainId, record.address, group.giftIds, reader)
    return readings === undefined ? undefined : { chain: 'v3', readings }
  }
  if (record.generation === 'v1-bnb') {
    const readings = await readBnbSentGifts(group.giftIds, reader ?? bnbReader(), record.address)
    return readings === undefined ? undefined : { chain: 'bnb', readings }
  }
  const readings = await readSentGifts(record.chainId, group.giftIds, reader)
  return readings === undefined || readings.vault !== record.address ? undefined : { chain: 'base', readings }
}

/**
 * Reads every vault the saved gifts are in, side by side, keyed by sentVaultKey: a vault that did not answer is
 * 'silent'. `read` is for tests.
 */
export async function readSentVaults(gifts: readonly Named[], read: (group: SentVaultGroup) => Promise<ChainReading | undefined> = readSentVault): Promise<ReadonlyMap<string, ChainReading | 'silent'>> {
  const answers = await Promise.all(groupSentByVault(gifts).map(async (group) => [group.key, (await read(group)) ?? ('silent' as const)] as const))
  return new Map(answers)
}

/** The reading for one saved gift's vault, or undefined when its vault was not read or names none. */
export function readingFor(gift: Named, readings: ReadonlyMap<string, ChainReading | 'silent'>): ChainReading | 'silent' | undefined {
  const key = sentVaultKey(gift)
  return key === null ? undefined : readings.get(key)
}

/** Every saved gift that has ended by its own vault's reading, keyed by sentGiftKey, as sealEnded takes it. */
export function sentFinals(gifts: readonly SentGift[], readings: ReadonlyMap<string, ChainReading | 'silent'>): Record<string, FinalState> {
  const finals: Record<string, FinalState> = {}
  for (const gift of gifts) {
    const final = endedAccordingTo(gift, readingFor(gift, readings))
    if (final !== null) finals[sentGiftKey(gift)] = final
  }
  return finals
}

/** A gift on the list, and whether only the first BNB Chain site's own keys know it (this site never edits those). */
export type ListedGift = Readonly<{ sent: SentGift; fromOldSite: boolean }>

/** The list as the page shows it: the gifts, and the keys of gifts whose making did not finish. */
export type SentList = Readonly<{ gifts: readonly ListedGift[]; unfinished: readonly MakingGift[] }>

/**
 * Puts every place a sent gift is kept into one list, newest first. A gift is one entry whichever place names it:
 * by sentGiftKey, its chain, its vault and its id, so the same id in two vaults is two gifts, and this browser's own
 * record wins over the first BNB site's. The keys of gifts still being made have no gift id yet, so they are told
 * apart by claim key, and a key whose gift is already on the list is not an unfinished gift. The first BNB site's
 * gifts are kept as they were read: nothing here writes to them.
 */
export function mergeSentSources(saved: readonly SentGift[], making: readonly MakingGift[], old: OldBnbGifts): SentList {
  const byGift = new Map<string, ListedGift>()
  for (const sent of saved) if (!byGift.has(sentGiftKey(sent))) byGift.set(sentGiftKey(sent), { sent, fromOldSite: false })
  for (const sent of old.sent) if (!byGift.has(sentGiftKey(sent))) byGift.set(sentGiftKey(sent), { sent, fromOldSite: true })
  const gifts = [...byGift.values()].sort((a, b) => b.sent.madeAt - a.sent.madeAt || Number(BigInt(b.sent.giftId) - BigInt(a.sent.giftId)))

  const finished = new Set(gifts.flatMap(({ sent }) => (sent.claimKey === null ? [] : [sent.claimKey.toLowerCase()])))
  const seen = new Set<string>()
  const unfinished: MakingGift[] = []
  for (const entry of [...making, ...old.making]) {
    const key = entry.claimKey.toLowerCase()
    if (finished.has(key) || seen.has(key)) continue
    seen.add(key)
    unfinished.push(entry)
  }
  return { gifts, unfinished }
}
