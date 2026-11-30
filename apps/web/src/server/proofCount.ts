import 'server-only'
import {
  createPublicClient,
  decodeEventLog,
  erc20Abi,
  getAbiItem,
  getAddress,
  http,
  isAddress,
  numberToHex,
  toEventSelector,
  zeroAddress,
  type Abi,
  type AbiEvent,
  type Address,
  type ContractFunctionParameters,
  type Hash,
  type Hex,
  type PublicClient,
} from 'viem'
import { bsc } from 'viem/chains'
import { giftVaultAbi as baseVaultAbi } from '@moi/base/abi/giftVault'
import { makeMainnetClient, makePublicClient } from '@moi/base/chain'
import { loadMainnetDeployment } from '@moi/base/deployment'
import { loadMainnetReadEnv, loadStoreEnv } from '@moi/base/env'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { boundedFetch } from '@moi/base/http'
import { MAX_LOCK_TTL_MS, SCRIPTS, makeStore, withLock, type Store } from '@moi/base/store'
import { DEFAULT_BSC_RPC_URL } from '@moi/bnb/chain'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { giftVaultAbi as bnbVaultAbi } from '@moi/bnb/generated/giftVaultAbi'
import historyFile from '../../../../chains/bnb/deployments/claims-history.json' with { type: 'json' }
import teamFile from '../../../../chains/team-wallets.json' with { type: 'json' }
import { VAULTS, currentVaultOn, vaultOn } from '../lib/vaults.ts'

// The proof number (threat model C33): for each Moi vault, the first ones and the ones new gifts go to, the
// distinct recipients in the vault's own GiftClaimed events, less the published team wallet list, kept up to date
// by an incremental scan whose cursor lives in the store. Two vaults on one chain id keep apart by their address
// in every key and lock, while a person who claimed from both is still one person. Recipients come from the
// event, never from who sent the transaction, so a relayer is never a user. An endpoint can hide a log it was asked
// for by answering an empty list, so each finished scan is held to the vault's own gifts: the line is complete only
// when the claims stored equal the claims those gifts hold at the block the scan reached. Not covered: a
// reorganisation deeper than a chain's confirmations, a hidden claim matched by a forged one so the totals still
// agree, and wallets the team holds but has not listed.

/** How long one call may scan, for every chain together, before it answers from the store. */
export const PROOF_BUDGET_MS = 5_000
// A lock outlives its scan by this much, so a chunk that started inside the budget finishes while still held.
const LOCK_MARGIN_MS = 60_000
/** A reply with more logs than this counts as too large: the chunk is split, so each store write stays small. */
export const MAX_LOGS_PER_CHUNK = 1_000
// Claims per store script, so one request stays far under the store's request size limit.
const STORE_BATCH = 200
// getGift calls per multicall. A gift's reply is at most about 1,100 bytes (a 512-byte note is the contracts' cap),
// so 200 stay well under the 1 MB reply cap boundedFetch sets, and use about 10 million gas, under the 50 million
// eth_call cap nodes set by default.
const GIFTS_PER_READ = 200
// The most gifts one vault's tally reads, 25 multicalls. A vault with more reads as 'chain_unavailable', never complete.
const MAX_TALLY_GIFTS = 5_000
// State.Claimed in chains/bnb/contracts/src/GiftVault.sol (None, Open, Claimed, Refunded).
const CLAIMED_STATE = 2
// The answer script names one key per team wallet per chain, so the list is capped.
const MAX_TEAM_WALLETS = 64

/** The endpoint the BNB Chain scan reads events from unless BNB_LOGS_RPC names another. */
export const DEFAULT_BNB_LOGS_RPC = 'https://bsc-rpc.publicnode.com'
// Measured 25 November 2026: publicnode refuses blocks older than about 5,748,000 behind the tip (some 30 days) as
// archive requests. The window sits a little inside that. On 26 November it answered eth_getLogs over at most
// 10,000 blocks, so BNB asks for half that.
const BNB_LOGS_WINDOW = 5_000_000n
// A keyless endpoint that still answers eth_call on old BNB state (zan.top serves old code but refuses eth_call
// without an account, measured 25 November 2026). Asked only to prove no gift was made in a stretch the logs
// endpoint no longer reaches.
const BNB_ARCHIVE_RPC = 'https://bsc-mainnet.public.blastapi.io'

/** Why a chain's count is not complete. */
export type IncompleteReason =
  | 'catching_up'
  | 'busy'
  | 'lock_lost'
  | 'chain_unavailable'
  | 'store_unavailable'
  | 'history_gap'
  | 'behind_window'

export type ChainCount = {
  chainId: number
  chain: string
  vault: Address
  /** Distinct recipients in the vault's GiftClaimed events, team wallets left out. */
  people: number
  /** How many of `people` received at least one gift whose sender is a team wallet. */
  peopleFromTeamGifts: number
  /** GiftClaimed events counted, team recipients included. */
  claims: number
  /**
   * The claims the vault's own gifts hold at the block this call's scan reached, read from the vault; absent when
   * the scan stopped before that read or the read failed.
   */
  vaultClaims?: number
  /** Every event up to this block is counted. A decimal string. */
  scannedTo: string
  /** The newest block the chain reported. A decimal string. */
  latest: string
  complete: boolean
  /** Why complete is false; absent when it is true. */
  reason?: IncompleteReason
}

export type ProofCount = {
  chains: ChainCount[]
  /** Distinct recipients across every chain, by checksummed address, team wallets left out. */
  people: number
  /**
   * How many of `people` received at least one gift a team wallet sent, in any vault. Counted across every vault
   * at once, so a person reached in two vaults is one, and the figure never exceeds `people`.
   */
  peopleFromTeamGifts: number
  teamWallets: number
  asOf: number
}

/** One counted claim. */
export type Claim = Readonly<{ giftId: bigint; recipient: Address; txHash: Hash; block: bigint }>

/** One stored claim as the proof page lists it, numbers as decimal strings. */
export type ClaimRow = { giftId: string; recipient: Address; recipientIsTeam: boolean; sender: Address; senderIsTeam: boolean; txHash: Hash; block: string }

/**
 * One token a vault lists: what the vault holds of it (balanceOf the vault) against what its open gifts owe in
 * it, both in raw units as decimal strings, read at the same block. covered is held >= owed.
 */
export type Reserve = { token: Address; symbol: string; decimals: number; held: string; owed: string; covered: boolean }

export type ProofDetails = {
  chains: Array<{
    chainId: number
    chain: string
    vault: Address
    /** Where a transaction on this chain is looked up: this, then its hash. */
    explorer: string
    /** The newest stored claims, newest first, at most MAX_CLAIM_ROWS. */
    claims: ClaimRow[]
    /** Every stored claim, those past the cap included. */
    claimsTotal: number
    reserves: Reserve[]
    /** The one block every reserve was read at, a decimal string; '' when reservesError is true. */
    reservesBlock: string
    reservesError: boolean
  }>
  teamWallets: Array<{ address: Address; role: string; chains: string[] }>
  asOf: number
}

/** One published team wallet: its address, what it is for, and the chains its entry names. */
export type TeamWallet = Readonly<{ address: Address; role: string; chains: readonly string[] }>

/** Thrown by a reader whose endpoint found too many events in a range to answer it. */
export class ReplyTooLarge extends Error {
  constructor() {
    super('The endpoint found too many events in this range to answer.')
    this.name = 'ReplyTooLarge'
  }
}

/** Thrown by readProofCount when there is nothing to show: no store answer, or no chain read and nothing stored. */
export class ProofUnavailable extends Error {
  readonly code: 'chain_unavailable' | 'store_unavailable'

  constructor(code: 'chain_unavailable' | 'store_unavailable') {
    super(code === 'store_unavailable' ? 'The store did not answer.' : 'No chain answered and nothing is stored.')
    this.name = 'ProofUnavailable'
    this.code = code
  }
}

/** The raw reads one chain's scan makes. Every reply is parsed here, never trusted as shaped. */
export type ProofReader = Readonly<{
  chainId: () => Promise<number>
  latestBlock: () => Promise<bigint>
  /** eth_getLogs for one address and one first topic over an inclusive range. Throws ReplyTooLarge when told the reply is too big. */
  logs: (filter: Readonly<{ address: Address; topic: Hex; fromBlock: bigint; toBlock: bigint }>) => Promise<unknown>
  /** The vault's getGift for each id at the latest block, in the order asked. */
  gifts: (giftIds: readonly bigint[]) => Promise<readonly unknown[]>
}>

/** Reads old state, to prove no gift was made before a block. */
export type ArchiveReader = Readonly<{ chainId: () => Promise<number>; nextGiftId: (blockNumber: bigint) => Promise<unknown> }>

/** The raw eth_getTransactionReceipt reply, null while the node does not know the transaction. */
export type ReceiptReader = Readonly<{ chainId: () => Promise<number>; receipt: (hash: Hash) => Promise<unknown> }>

/** The raw reads behind a vault's reserves, through the same endpoint as the chain's `reader`. */
export type ReserveReader = Readonly<{
  /** The vault's listedTokens() at a block. */
  listedTokens: (blockNumber: bigint) => Promise<unknown>
  /** For each token, in the order asked, all at one block: [balanceOf(vault), what open gifts owe in it, symbol, decimals]. */
  tokens: (tokens: readonly Address[], blockNumber: bigint) => Promise<readonly unknown[]>
}>

/** The raw reads behind a vault's own claim tally, through the same endpoint as the chain's `reserves`. */
export type ClaimTally = Readonly<{
  /** 'state': single-slot gifts, one claim when the state is Claimed (the first BNB vault); 'claimed': the gift's claimed field. */
  kind: 'state' | 'claimed'
  /** The vault's nextGiftId at a block. */
  nextGiftId: (blockNumber: bigint) => Promise<unknown>
  /** The vault's getGift for each id, in the order asked, all at one block. */
  gifts: (giftIds: readonly bigint[], blockNumber: bigint) => Promise<readonly unknown[]>
}>

/** Claims rebuilt once for a stretch no endpoint serves logs for: every gift up to throughGiftId, one claim each. */
export type ClaimsHistory = Readonly<{ throughGiftId: bigint; scannedThroughBlock: bigint; claims: readonly Claim[] }>

export type ProofChain = Readonly<{
  chainId: number
  chain: string
  vault: Address
  deployBlock: bigint
  /** Blocks left unscanned behind the latest, so a short reorganisation never touches a counted event. */
  confirmations: bigint
  /** The widest range one eth_getLogs asks for, no more than the endpoint was measured to accept. */
  maxRange: bigint
  /** How far behind the latest block the logs endpoint still answers; absent when it serves the whole chain. */
  logsWindow?: bigint
  claimEvent: AbiEvent
  reader: ProofReader
  history?: ClaimsHistory
  archive?: ArchiveReader
  /** The official node, asked for each live claim's receipt before it counts, when logs come from a third party. */
  confirm?: ReceiptReader
  /** Absent: the chain's reserves are reported as not read. */
  reserves?: ReserveReader
  /** What the vault's gifts hold in claims, which a finished scan must match to be complete. */
  tally: ClaimTally
}>

export type ProofDeps = Readonly<{
  store: Store
  /** In the order the answer lists them. */
  chains: readonly ProofChain[]
  team: readonly Address[]
  budgetMs?: number
  now?: () => number
  log?: (line: Readonly<Record<string, string | number>>) => void
}>

/** What readProofDetails reads: the count's wiring, plus the published team list behind `team`. */
export type DetailsDeps = ProofDeps & Readonly<{ teamList: readonly TeamWallet[] }>

/** The Lua scripts, exported so the test fake can run the same logic under the same names. */
export const PROOF_SCRIPTS = {
  // KEYS: claims (sorted by block), the chain's people, everyone's people, gift senders, then the from-sets of
  // this batch's senders. ARGV in sixes: claim, block, recipient, gift id, sender, the KEYS index of that
  // sender's from-set. Every write is a set or hash entry named by what it records, so a replay changes nothing.
  // Callers send at most STORE_BATCH claims.
  store: `#!lua flags=allow-key-locking
for i = 1, #ARGV, 6 do
  redis.call('ZADD', KEYS[1], ARGV[i + 1], ARGV[i])
  redis.call('SADD', KEYS[2], ARGV[i + 2])
  redis.call('SADD', KEYS[3], ARGV[i + 2])
  redis.call('HSET', KEYS[4], ARGV[i + 3], ARGV[i + 4])
  redis.call('SADD', KEYS[tonumber(ARGV[i + 5])], ARGV[i + 2])
end
return 'stored'`,
  senders: `#!lua flags=no-writes,allow-key-locking
return redis.call('HMGET', KEYS[1], unpack(ARGV))`,
  // KEYS[1] is everyone's people; then per chain: cursor, seen, claims, people, and one from-set per team wallet.
  // ARGV: chain count, team size, the team wallets, then each chain's latest block or ''. The latest block only
  // moves forward. The loop over the team's from-sets is bounded by claims of gifts the team itself sent.
  // Reply: everyone's people, then five per chain (cursor, seen, claims, people, people from team gifts), then
  // the people from team gifts across every chain, each person once however many vaults reached them.
  answer: `#!lua flags=allow-key-locking
local chains = tonumber(ARGV[1])
local size = tonumber(ARGV[2])
local team = {}
for t = 1, size do team[ARGV[2 + t]] = true end
local function outside(key)
  local n = redis.call('SCARD', key)
  for t = 1, size do n = n - redis.call('SISMEMBER', key, ARGV[2 + t]) end
  return n
end
local out = { outside(KEYS[1]) }
local everyFromTeam, everyCount = {}, 0
for c = 0, chains - 1 do
  local base = 1 + c * (4 + size)
  local latest = ARGV[3 + size + c]
  local seen = redis.call('GET', KEYS[base + 2])
  if latest ~= '' and ((not seen) or #latest > #seen or (#latest == #seen and latest > seen)) then
    redis.call('SET', KEYS[base + 2], latest)
    seen = latest
  end
  local fromTeam, count = {}, 0
  for t = 1, size do
    local members = redis.call('SMEMBERS', KEYS[base + 4 + t])
    for i = 1, #members do
      if not team[members[i]] and not fromTeam[members[i]] then
        fromTeam[members[i]] = true
        count = count + 1
      end
      if not team[members[i]] and not everyFromTeam[members[i]] then
        everyFromTeam[members[i]] = true
        everyCount = everyCount + 1
      end
    end
  end
  out[#out + 1] = redis.call('GET', KEYS[base + 1]) or ''
  out[#out + 1] = seen or ''
  out[#out + 1] = redis.call('ZCARD', KEYS[base + 3])
  out[#out + 1] = outside(KEYS[base + 4])
  out[#out + 1] = count
end
out[#out + 1] = everyCount
return out`,
  recent: `#!lua flags=no-writes,allow-key-locking
return redis.call('ZREVRANGE', KEYS[1], 0, tonumber(ARGV[1]) - 1, 'WITHSCORES')`,
  // KEYS[1] is a chain's claims. How many there are, then the newest ARGV[1] with their blocks, in one script so
  // the total and the rows describe the same moment.
  claims: `#!lua flags=no-writes,allow-key-locking
local out = { redis.call('ZCARD', KEYS[1]) }
local newest = redis.call('ZREVRANGE', KEYS[1], 0, tonumber(ARGV[1]) - 1, 'WITHSCORES')
for i = 1, #newest do out[#out + 1] = newest[i] end
return out`,
  // KEYS[1] is a chain's claims, history included: how many are stored, the figure the vault's tally must match.
  counted: `#!lua flags=no-writes,allow-key-locking
return redis.call('ZCARD', KEYS[1])`,
} as const

const HASH = /^0x[0-9a-fA-F]{64}$/
const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/
const DATA = /^0x(?:[0-9a-fA-F]{2})*$/
const DECIMAL = /^(0|[1-9][0-9]{0,19})$/
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/
const CHAIN_NAMES: ReadonlySet<unknown> = new Set(['base', 'bnb'])

/**
 * The entries of a published team list, addresses checksummed. One key holds the same address on every EVM chain,
 * so a listed wallet is left out on every chain, whatever chains its entry names. Throws on a missing date, an
 * address not written in checksum form, an empty role, an unknown chain, a repeated address, or more than 64 wallets.
 */
export function parseTeamList(file: unknown): readonly TeamWallet[] {
  if (typeof file !== 'object' || file === null) throw new TypeError('The team wallet list is not an object.')
  const { updated, wallets } = file as { updated?: unknown; wallets?: unknown }
  if (typeof updated !== 'string' || !DAY.test(updated)) throw new TypeError('The team wallet list has no updated date.')
  if (!Array.isArray(wallets) || wallets.length === 0 || wallets.length > MAX_TEAM_WALLETS) {
    throw new TypeError(`The team wallet list must hold 1 to ${MAX_TEAM_WALLETS} wallets.`)
  }
  const seen = new Set<Address>()
  const entries: TeamWallet[] = []
  for (const wallet of wallets) {
    const { address, role, chains } = (typeof wallet === 'object' && wallet !== null ? wallet : {}) as Record<string, unknown>
    if (typeof address !== 'string' || !isAddress(address) || getAddress(address) !== address) {
      throw new TypeError('A team wallet address is not a checksummed address.')
    }
    if (typeof role !== 'string' || role.trim() === '' || role.length > 80) throw new TypeError('A team wallet has no role.')
    if (!Array.isArray(chains) || chains.length === 0 || !chains.every((chain) => CHAIN_NAMES.has(chain)) || new Set(chains).size !== chains.length) {
      throw new TypeError('A team wallet names no chain, or one Moi is not on.')
    }
    if (seen.has(address)) throw new TypeError('The team wallet list names an address twice.')
    seen.add(address)
    entries.push(Object.freeze({ address, role, chains: Object.freeze([...(chains as string[])]) }))
  }
  return Object.freeze(entries)
}

/** The addresses of a published team list, checksummed, as parseTeamList reads them. */
export function parseTeamWallets(file: unknown): readonly Address[] {
  return Object.freeze(parseTeamList(file).map((wallet) => wallet.address))
}

/** The published team list, chains/team-wallets.json, with each wallet's role and chains. */
export const TEAM_LIST: readonly TeamWallet[] = parseTeamList(teamFile)

/** The addresses of TEAM_LIST. */
export const TEAM_WALLETS: readonly Address[] = Object.freeze(TEAM_LIST.map((wallet) => wallet.address))

function safeBlock(value: unknown): bigint | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined
}

/**
 * A claims history file for one vault: every gift up to throughGiftId with exactly one claim each, every claim at
 * or after the deploy block and no later than scannedThroughBlock. Recipients come back checksummed and hashes
 * in lowercase. Throws on anything else, so a damaged file stops the server instead of shipping a count.
 */
export function parseClaimsHistory(file: unknown, vault: Readonly<{ chainId: number; address: Address; deployBlock: bigint }>): ClaimsHistory {
  const fail = () => new TypeError(`The claims history for chain ${vault.chainId} is malformed.`)
  if (typeof file !== 'object' || file === null) throw fail()
  const f = file as Record<string, unknown>
  const through = safeBlock(f.throughGiftId)
  const scanned = safeBlock(f.scannedThroughBlock)
  if (f.chainId !== vault.chainId || typeof f.vault !== 'string' || !isAddress(f.vault) || getAddress(f.vault) !== getAddress(vault.address)) throw fail()
  if (through === undefined || through < 1n || scanned === undefined || scanned < vault.deployBlock) throw fail()
  if (!Array.isArray(f.claims) || f.claims.length !== Number(through)) throw fail()
  const ids = new Set<bigint>()
  const claims = f.claims.map((entry: unknown): Claim => {
    const c = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>
    const giftId = safeBlock(c.giftId)
    const block = safeBlock(c.block)
    if (giftId === undefined || giftId < 1n || giftId > through || ids.has(giftId)) throw fail()
    if (block === undefined || block < vault.deployBlock || block > scanned) throw fail()
    if (typeof c.recipient !== 'string' || !isAddress(c.recipient) || typeof c.txHash !== 'string' || !HASH.test(c.txHash)) throw fail()
    ids.add(giftId)
    return { giftId, recipient: getAddress(c.recipient), txHash: c.txHash.toLowerCase() as Hash, block }
  })
  return Object.freeze({ throughGiftId: through, scannedThroughBlock: scanned, claims: Object.freeze(claims) })
}

type ParsedLog = Readonly<{ address: Address; topics: readonly Hex[]; data: Hex; block: bigint; txHash: Hash; removed: boolean }>

// A log as eth_getLogs and receipts return it. Throws on any field out of shape: a reply that does not parse is
// never half-read.
function parseLog(raw: unknown): ParsedLog {
  if (typeof raw !== 'object' || raw === null) throw new TypeError('A log is not an object.')
  const l = raw as Record<string, unknown>
  const topics = l.topics
  if (typeof l.address !== 'string' || !isAddress(l.address)) throw new TypeError('A log has no address.')
  if (!Array.isArray(topics) || topics.length === 0 || topics.length > 4 || !topics.every((t) => typeof t === 'string' && HASH.test(t))) {
    throw new TypeError('A log has malformed topics.')
  }
  if (typeof l.data !== 'string' || !DATA.test(l.data)) throw new TypeError('A log has malformed data.')
  if (typeof l.blockNumber !== 'string' || !QUANTITY.test(l.blockNumber)) throw new TypeError('A log has no block number.')
  if (typeof l.transactionHash !== 'string' || !HASH.test(l.transactionHash)) throw new TypeError('A log has no transaction hash.')
  return {
    address: getAddress(l.address),
    topics: topics.map((t: string) => t.toLowerCase() as Hex),
    data: l.data as Hex,
    block: BigInt(l.blockNumber),
    txHash: l.transactionHash.toLowerCase() as Hash,
    removed: l.removed === true,
  }
}

// Strict: data and topics must be exactly the event's shape, or it throws.
function decodeClaim(chain: ProofChain, log: ParsedLog): Claim {
  const event = decodeEventLog({ abi: [chain.claimEvent], data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true })
  const args = event.args as Record<string, unknown>
  if (typeof args.giftId !== 'bigint' || args.giftId < 1n || typeof args.recipient !== 'string' || !isAddress(args.recipient, { strict: false })) {
    throw new TypeError('A claim log does not decode.')
  }
  return { giftId: args.giftId, recipient: getAddress(args.recipient), txHash: log.txHash, block: log.block }
}

function giftSender(raw: unknown): Address | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const sender = (raw as { sender?: unknown }).sender
  if (typeof sender !== 'string' || !isAddress(sender, { strict: false })) return undefined
  const address = getAddress(sender)
  return address === zeroAddress ? undefined : address
}

type ChainKeys = Readonly<{ cursor: string; seen: string; claims: string; people: string; senders: string; from: (sender: Address) => string }>

// Every proof key carries the one hash tag {proof}, so the answer script may read every chain's keys at once.
function proofKey(store: Store, rest: string): string {
  return `${store.prefix}proof:{proof}:${rest}`
}

function keysFor(store: Store, chain: ProofChain): ChainKeys {
  const at = `${chain.chainId}:${chain.vault.toLowerCase()}`
  return {
    cursor: proofKey(store, `${at}:cursor`),
    seen: proofKey(store, `${at}:seen`),
    claims: proofKey(store, `${at}:claims`),
    people: proofKey(store, `${at}:people`),
    senders: proofKey(store, `${at}:senders`),
    from: (sender) => proofKey(store, `${at}:from:${sender.toLowerCase()}`),
  }
}

const everyonesPeople = (store: Store) => proofKey(store, 'people')
const claimMember = (claim: Claim) => `${claim.giftId}:${claim.recipient}:${claim.txHash}`

async function readCursorAt(store: Store, key: string): Promise<bigint | null | 'store_unavailable'> {
  let value: unknown
  try {
    value = await store.redis.get(key)
  } catch {
    return 'store_unavailable'
  }
  if (value === null) return null
  return typeof value === 'string' && DECIMAL.test(value) ? BigInt(value) : 'store_unavailable'
}

// Forward only, with the keeper's own cursor script, so a scanner that lost its lock can never wind it back.
async function moveCursor(store: Store, key: string, block: bigint): Promise<boolean> {
  try {
    const reply: unknown = await store.redis.eval(SCRIPTS.cursor, [key], [block.toString()])
    return typeof reply === 'string' && DECIMAL.test(reply) && BigInt(reply) >= block
  } catch {
    return false
  }
}

async function readSenders(store: Store, key: string, giftIds: readonly bigint[]): Promise<Map<bigint, Address> | 'store_unavailable'> {
  const found = new Map<bigint, Address>()
  for (let i = 0; i < giftIds.length; i += STORE_BATCH) {
    const batch = giftIds.slice(i, i + STORE_BATCH)
    let reply: unknown
    try {
      reply = await store.redis.eval(PROOF_SCRIPTS.senders, [key], batch.map(String))
    } catch {
      return 'store_unavailable'
    }
    if (!Array.isArray(reply) || reply.length !== batch.length) return 'store_unavailable'
    for (let j = 0; j < batch.length; j += 1) {
      const value: unknown = reply[j]
      if (value === null) continue
      if (typeof value !== 'string' || !isAddress(value)) return 'store_unavailable'
      found.set(batch[j] as bigint, getAddress(value))
    }
  }
  return found
}

type Senders = Readonly<{ senders: Map<bigint, Address>; fetched: readonly bigint[] }>

// Each gift's sender: from the store's cache, else from the vault's getGift. `fetched` names the gifts whose
// sender came from the chain, so is not cached yet.
async function sendersOf(deps: ProofDeps, chain: ProofChain, keys: ChainKeys, giftIds: readonly bigint[]): Promise<Senders | IncompleteReason> {
  const senders = await readSenders(deps.store, keys.senders, giftIds)
  if (senders === 'store_unavailable') return 'store_unavailable'
  const missing = giftIds.filter((id) => !senders.has(id))
  if (missing.length === 0) return { senders, fetched: [] }
  let gifts: readonly unknown[]
  try {
    // C32: only the endpoint itself says which chain its answers come from.
    if ((await chain.reader.chainId()) !== chain.chainId) return 'chain_unavailable'
    gifts = await chain.reader.gifts(missing)
  } catch {
    return 'chain_unavailable'
  }
  if (gifts.length !== missing.length) return 'chain_unavailable'
  for (let i = 0; i < missing.length; i += 1) {
    const sender = giftSender(gifts[i])
    if (sender === undefined) return 'chain_unavailable'
    senders.set(missing[i] as bigint, sender)
  }
  return { senders, fetched: missing }
}

// Each claim with its gift's sender, read from the store's cache, else from the vault's getGift and cached with
// the claim. undefined when everything is stored.
async function storeClaims(deps: ProofDeps, chain: ProofChain, keys: ChainKeys, claims: readonly Claim[]): Promise<IncompleteReason | undefined> {
  if (claims.length === 0) return undefined
  const found = await sendersOf(deps, chain, keys, [...new Set(claims.map((claim) => claim.giftId))])
  if (typeof found === 'string') return found
  return writeClaims(deps, keys, claims, found.senders)
}

// Writes each claim with its gift's sender, which `senders` must hold. Every write is idempotent, so a claim
// stored before is stored again unchanged.
async function writeClaims(deps: ProofDeps, keys: ChainKeys, claims: readonly Claim[], senders: ReadonlyMap<bigint, Address>): Promise<IncompleteReason | undefined> {
  for (let i = 0; i < claims.length; i += STORE_BATCH) {
    const batch = claims.slice(i, i + STORE_BATCH)
    const fromKeys = [...new Set(batch.map((claim) => keys.from(senders.get(claim.giftId) as Address)))]
    const keyList = [keys.claims, keys.people, everyonesPeople(deps.store), keys.senders, ...fromKeys]
    const args = batch.flatMap((claim) => {
      const sender = senders.get(claim.giftId) as Address
      return [claimMember(claim), claim.block.toString(), claim.recipient, claim.giftId.toString(), sender, String(5 + fromKeys.indexOf(keys.from(sender)))]
    })
    let reply: unknown
    try {
      reply = await deps.store.redis.eval(PROOF_SCRIPTS.store, keyList, args)
    } catch {
      return 'store_unavailable'
    }
    if (reply !== 'stored') return 'store_unavailable'
  }
  return undefined
}

function receiptHolds(chain: ProofChain, raw: unknown, claim: Claim, topic: Hex): boolean {
  if (typeof raw !== 'object' || raw === null) return false
  const r = raw as Record<string, unknown>
  if (r.status !== '0x1' || typeof r.blockNumber !== 'string' || !QUANTITY.test(r.blockNumber) || BigInt(r.blockNumber) !== claim.block) return false
  if (!Array.isArray(r.logs)) return false
  return r.logs.some((entry: unknown) => {
    try {
      const log = parseLog(entry)
      if (log.address !== chain.vault || log.topics[0] !== topic || log.txHash !== claim.txHash) return false
      const found = decodeClaim(chain, log)
      return found.giftId === claim.giftId && found.recipient === claim.recipient
    } catch {
      return false
    }
  })
}

// Keeps the claims the official node's receipts hold. A receipt the node does not know yet throws, so the chunk
// is tried again later; one that does not hold the claim drops it, since the logs endpoint said something the
// chain does not.
async function confirmClaims(deps: ProofDeps, chain: ProofChain, claims: readonly Claim[], topic: Hex): Promise<readonly Claim[]> {
  const confirm = chain.confirm
  if (confirm === undefined || claims.length === 0) return claims
  if ((await confirm.chainId()) !== chain.chainId) throw new Error('The receipt node is on another chain.')
  const receipts = new Map<Hash, unknown>()
  const kept: Claim[] = []
  for (const claim of claims) {
    if (!receipts.has(claim.txHash)) receipts.set(claim.txHash, await confirm.receipt(claim.txHash))
    const receipt = receipts.get(claim.txHash)
    if (receipt === null || receipt === undefined) throw new Error('The receipt node does not know this transaction yet.')
    if (receiptHolds(chain, receipt, claim, topic)) kept.push(claim)
    else deps.log?.({ event: 'proof_claim_unconfirmed', chainId: chain.chainId, txHash: claim.txHash })
  }
  return kept
}

// One chunk's claims, parsed strictly. A log from any other address, another event, or a removed log is dropped;
// anything malformed throws, so the chunk fails and the cursor stays where it was.
async function readChunk(deps: ProofDeps, chain: ProofChain, topic: Hex, fromBlock: bigint, toBlock: bigint): Promise<readonly Claim[]> {
  const raw = await chain.reader.logs({ address: chain.vault, topic, fromBlock, toBlock })
  if (!Array.isArray(raw)) throw new TypeError('The logs reply is not a list.')
  if (raw.length > MAX_LOGS_PER_CHUNK) throw new ReplyTooLarge()
  const claims: Claim[] = []
  for (const entry of raw) {
    const log = parseLog(entry)
    if (log.removed || log.address !== chain.vault || log.topics[0] !== topic) continue
    if (log.block < fromBlock || log.block > toBlock) throw new RangeError('A log lies outside the range asked for.')
    claims.push(decodeClaim(chain, log))
  }
  return confirmClaims(deps, chain, claims, topic)
}

// True when nextGiftId at `block` shows no gift after the history's last, so no claim can sit between the
// history's end and that block.
async function noGiftSince(chain: ProofChain, history: ClaimsHistory, block: bigint): Promise<IncompleteReason | undefined> {
  if (chain.archive === undefined) return 'behind_window'
  try {
    if ((await chain.archive.chainId()) !== chain.chainId) return 'chain_unavailable'
    const next = await chain.archive.nextGiftId(block)
    if (typeof next !== 'bigint') return 'chain_unavailable'
    return next === history.throughGiftId + 1n ? undefined : 'history_gap'
  } catch {
    return 'chain_unavailable'
  }
}

type Advance = Readonly<{ reason?: IncompleteReason; vaultClaims?: number }>

// One gift's claims as the vault records them, or undefined for a reply out of shape. A gift below nextGiftId is
// never None, so a first-vault state outside Open, Claimed and Refunded is out of shape too.
function claimsIn(kind: ClaimTally['kind'], raw: unknown): number | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const gift = raw as { state?: unknown; claimed?: unknown }
  if (kind === 'state') {
    if (gift.state !== 1 && gift.state !== CLAIMED_STATE && gift.state !== 3) return undefined
    return gift.state === CLAIMED_STATE ? 1 : 0
  }
  const claimed = gift.claimed
  return typeof claimed === 'number' && Number.isSafeInteger(claimed) && claimed >= 0 && claimed <= 0xffff_ffff ? claimed : undefined
}

// The claims every gift of the vault holds at `block`, all read at that one block; undefined when any read fails
// or answers out of shape, or the vault has more gifts than one tally reads.
async function vaultClaimsAt(chain: ProofChain, block: bigint): Promise<number | undefined> {
  // The vault did not exist yet, so its gifts held nothing.
  if (block < chain.deployBlock) return 0
  try {
    const next = await chain.tally.nextGiftId(block)
    if (typeof next !== 'bigint' || next < 1n || next - 1n > BigInt(MAX_TALLY_GIFTS)) return undefined
    let held = 0
    for (let first = 1n; first < next; first += BigInt(GIFTS_PER_READ)) {
      const ids: bigint[] = []
      for (let id = first; id < next && id < first + BigInt(GIFTS_PER_READ); id += 1n) ids.push(id)
      const gifts = await chain.tally.gifts(ids, block)
      if (!Array.isArray(gifts) || gifts.length !== ids.length) return undefined
      for (const gift of gifts) {
        const claims = claimsIn(chain.tally.kind, gift)
        if (claims === undefined) return undefined
        held += claims
      }
    }
    return Number.isSafeInteger(held) ? held : undefined
  } catch {
    return undefined
  }
}

// C33: the claims stored for the vault, history included, against what its own gifts hold at the block the scan
// reached. Any difference either way leaves the line incomplete, so a logs endpoint that answered an empty list for
// blocks it no longer serves shows as a gap rather than a lower count.
async function checkTally(deps: ProofDeps, chain: ProofChain, keys: ChainKeys, block: bigint, stillHeld: () => Promise<boolean>): Promise<Advance> {
  if (!(await stillHeld())) return { reason: 'lock_lost' }
  let reply: unknown
  try {
    reply = await deps.store.redis.eval(PROOF_SCRIPTS.counted, [keys.claims], [])
  } catch {
    return { reason: 'store_unavailable' }
  }
  const counted = countOf(reply)
  if (counted === undefined) return { reason: 'store_unavailable' }
  const vaultClaims = await vaultClaimsAt(chain, block)
  if (vaultClaims === undefined) return { reason: 'chain_unavailable' }
  if (counted !== vaultClaims) {
    deps.log?.({ event: 'proof_claims_missing', chainId: chain.chainId, vault: chain.vault, block: block.toString(), counted, held: vaultClaims })
    return { reason: 'history_gap', vaultClaims }
  }
  return { vaultClaims }
}

async function advance(deps: ProofDeps, chain: ProofChain, latest: bigint, deadline: number, stillHeld: () => Promise<boolean>): Promise<Advance> {
  const now = deps.now ?? Date.now
  const keys = keysFor(deps.store, chain)
  const topic = toEventSelector(chain.claimEvent)
  const target = latest - chain.confirmations
  let cursor = await readCursorAt(deps.store, keys.cursor)
  if (cursor === 'store_unavailable') return { reason: 'store_unavailable' }

  const history = chain.history
  if (history !== undefined && (cursor === null || cursor < history.scannedThroughBlock)) {
    const stored = await storeClaims(deps, chain, keys, history.claims)
    if (stored !== undefined) return { reason: stored }
    if (!(await moveCursor(deps.store, keys.cursor, history.scannedThroughBlock))) return { reason: 'store_unavailable' }
    cursor = history.scannedThroughBlock
  }

  let start = cursor === null || cursor < chain.deployBlock ? chain.deployBlock : cursor + 1n
  if (chain.logsWindow !== undefined && start < latest - chain.logsWindow) {
    const oldest = latest - chain.logsWindow
    // Only the history's own end can be bridged: there the vault's gift count proves the stretch held no claim.
    if (history === undefined || cursor !== history.scannedThroughBlock) return { reason: 'behind_window' }
    const gap = await noGiftSince(chain, history, oldest)
    if (gap !== undefined) return { reason: gap }
    if (!(await moveCursor(deps.store, keys.cursor, oldest - 1n))) return { reason: 'store_unavailable' }
    start = oldest
  }

  let size = chain.maxRange
  while (start <= target) {
    if (now() >= deadline) return { reason: 'catching_up' }
    const end = start + size - 1n < target ? start + size - 1n : target
    let claims: readonly Claim[]
    try {
      claims = await readChunk(deps, chain, topic, start, end)
    } catch (error) {
      if (error instanceof ReplyTooLarge && size > 1n) {
        size /= 2n
        continue
      }
      return { reason: 'chain_unavailable' }
    }
    if (!(await stillHeld())) return { reason: 'lock_lost' }
    const stored = await storeClaims(deps, chain, keys, claims)
    if (stored !== undefined) return { reason: stored }
    if (!(await moveCursor(deps.store, keys.cursor, end))) return { reason: 'store_unavailable' }
    start = end + 1n
  }
  // start - 1 is the cursor now: the last block whose claims are all stored.
  return checkTally(deps, chain, keys, start - 1n, stillHeld)
}

type Scan = Readonly<{ latest?: bigint; reason?: IncompleteReason; vaultClaims?: number }>

// One vault, under its own lock, so two requests never scan the same range at once. The lock names the vault as
// well as the chain, since two vaults on one chain id keep separate cursors and must not wait on each other.
async function scanChain(deps: ProofDeps, chain: ProofChain, budgetMs: number, deadline: number): Promise<Scan> {
  let latest: bigint
  try {
    // C32: the configured chain says what we meant; only the endpoint itself says where its answers come from.
    if ((await chain.reader.chainId()) !== chain.chainId) return { reason: 'chain_unavailable' }
    latest = await chain.reader.latestBlock()
  } catch {
    return { reason: 'chain_unavailable' }
  }
  const ttl = Math.min(MAX_LOCK_TTL_MS, budgetMs + LOCK_MARGIN_MS)
  try {
    const ran = await withLock(deps.store, `proof:${chain.chainId}:${chain.vault.toLowerCase()}`, ttl, (stillHeld) => advance(deps, chain, latest, deadline, stillHeld))
    if (!ran.ran) return { latest, reason: ran.reason === 'busy' ? 'busy' : 'store_unavailable' }
    if (ran.lost && ran.value.reason === undefined) return { latest, reason: 'lock_lost' }
    return { latest, ...ran.value }
  } catch {
    return { latest, reason: 'chain_unavailable' }
  }
}

function countOf(value: unknown): number | undefined {
  const n = typeof value === 'string' && DECIMAL.test(value) ? Number(value) : value
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined
}

function blockOf(value: unknown): bigint | null | undefined {
  if (value === '' || value === null) return null
  return typeof value === 'string' && DECIMAL.test(value) ? BigInt(value) : undefined
}

/** How long an answer is reused for the same deps before the next call scans again. */
export const PROOF_REUSE_MS = 15_000

type SharedCount = { running?: Promise<ProofCount>; last?: Readonly<{ count: ProofCount; at: number }> }
// Kept per deps object: the live wiring is built once per server instance, so every request there shares one
// entry, while each test's own deps stays apart. A failed call is never kept.
const sharedCounts = new WeakMap<ProofDeps, SharedCount>()

/**
 * The proof number for every chain in `deps.chains`. A call made while another with the same deps is running
 * gets that call's promise, and an answer is reused for PROOF_REUSE_MS (by `deps.now`); otherwise the call first
 * advances each chain's scan from its stored cursor (all chains at once, within `budgetMs`, default
 * PROOF_BUDGET_MS), then answers from the store, so one chain failing never hides another: its entry keeps the
 * numbers last stored, with complete false and a reason. A chunk's claims are stored before the cursor moves past
 * it, and a failed chunk leaves the cursor where it was. A vault whose scan finished is complete only when its
 * stored claims, history included, equal what its gifts hold at the block reached (`vaultClaims`, read through
 * `tally`); a difference either way is 'history_gap' and logs proof_claims_missing, and a failed read is
 * 'chain_unavailable'.
 * Team wallets are compared by checksummed address, the form every recipient is stored in.
 * Rejects with ProofUnavailable('store_unavailable') when the store does not answer, ProofUnavailable('chain_unavailable')
 * when no chain answered and no chain has anything stored, and TypeError for a budget outside 1 ms to 10 minutes.
 */
export function readProofCount(deps: ProofDeps): Promise<ProofCount> {
  const now = deps.now ?? Date.now
  let shared = sharedCounts.get(deps)
  if (shared === undefined) {
    shared = {}
    sharedCounts.set(deps, shared)
  }
  if (shared.running !== undefined) return shared.running
  const last = shared.last
  const age = last === undefined ? Number.NaN : now() - last.at
  // A clock that moved backwards reads as stale, so the next call scans rather than keeping an answer indefinitely.
  if (last !== undefined && age >= 0 && age < PROOF_REUSE_MS) return Promise.resolve(last.count)
  const entry = shared
  const running = countNow(deps)
  entry.running = running
  // Registered before any caller's own handler, so the entry is settled by the time a caller sees the answer.
  running.then(
    (count) => {
      entry.running = undefined
      entry.last = { count, at: now() }
    },
    () => {
      entry.running = undefined
    },
  )
  return running
}

async function countNow(deps: ProofDeps): Promise<ProofCount> {
  const budgetMs = deps.budgetMs ?? PROOF_BUDGET_MS
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 600_000) throw new TypeError('budgetMs must be 1 to 600,000.')
  const now = deps.now ?? Date.now
  const team = [...new Set(deps.team.map((address) => getAddress(address)))]
  const deadline = now() + budgetMs
  const scans = await Promise.all(deps.chains.map((chain) => scanChain(deps, chain, budgetMs, deadline)))
  for (const [i, scan] of scans.entries()) {
    if (scan.reason !== undefined) deps.log?.({ event: 'proof_scan_incomplete', chainId: deps.chains[i]?.chainId ?? 0, reason: scan.reason })
  }

  const keys = deps.chains.map((chain) => keysFor(deps.store, chain))
  const keyList = [everyonesPeople(deps.store), ...keys.flatMap((k) => [k.cursor, k.seen, k.claims, k.people, ...team.map((wallet) => k.from(wallet))])]
  const args = [String(deps.chains.length), String(team.length), ...team, ...scans.map((scan) => scan.latest?.toString() ?? '')]
  let reply: unknown
  try {
    reply = await deps.store.redis.eval(PROOF_SCRIPTS.answer, keyList, args)
  } catch {
    throw new ProofUnavailable('store_unavailable')
  }
  if (!Array.isArray(reply) || reply.length !== 2 + 5 * deps.chains.length) throw new ProofUnavailable('store_unavailable')
  const people = countOf(reply[0])
  if (people === undefined) throw new ProofUnavailable('store_unavailable')
  // A part larger than its whole means the store answered out of shape, so nothing is shown rather than a wrong split.
  const peopleFromTeamGifts = countOf(reply[reply.length - 1])
  if (peopleFromTeamGifts === undefined || peopleFromTeamGifts > people) throw new ProofUnavailable('store_unavailable')

  const chains = deps.chains.map((chain, i): ChainCount => {
    const [cursor, seen, claims, chainPeople, fromTeam] = reply.slice(1 + 5 * i, 6 + 5 * i) as unknown[]
    const stored = { cursor: blockOf(cursor), seen: blockOf(seen), claims: countOf(claims), people: countOf(chainPeople), fromTeam: countOf(fromTeam) }
    if (stored.cursor === undefined || stored.seen === undefined || stored.claims === undefined || stored.people === undefined || stored.fromTeam === undefined) {
      throw new ProofUnavailable('store_unavailable')
    }
    const scan = scans[i] as Scan
    // Nothing scanned yet: everything before the deploy block is trivially counted, since the vault did not exist.
    const scannedTo = stored.cursor ?? chain.deployBlock - 1n
    return {
      chainId: chain.chainId,
      chain: chain.chain,
      vault: chain.vault,
      people: stored.people,
      peopleFromTeamGifts: stored.fromTeam,
      claims: stored.claims,
      ...(scan.vaultClaims === undefined ? {} : { vaultClaims: scan.vaultClaims }),
      scannedTo: scannedTo.toString(),
      latest: (scan.latest ?? stored.seen ?? scannedTo).toString(),
      complete: scan.reason === undefined,
      ...(scan.reason === undefined ? {} : { reason: scan.reason }),
    }
  })
  const nothingStored = chains.every((chain, i) => blockOf((reply as unknown[])[1 + 5 * i]) === null && chain.reason === 'chain_unavailable')
  if (chains.length > 0 && nothingStored) throw new ProofUnavailable('chain_unavailable')
  return { chains, people, peopleFromTeamGifts, teamWallets: team.length, asOf: now() }
}

/** The last block a chain's scan has fully stored; null before its first chunk. */
export async function readScanCursor(store: Store, chain: ProofChain): Promise<bigint | null | 'store_unavailable'> {
  return readCursorAt(store, keysFor(store, chain).cursor)
}

export type CursorReset = Readonly<{ before: bigint | null; after: bigint | null }>

/**
 * Moves a vault's scan cursor back so the next count reads its events again: to the end of its claims history when
 * it has one, else to the block before its deploy block, so the deploy block itself is read. A cursor already at or
 * behind that point, or none yet, is left as it is, so a history not yet stored is still stored by the next scan.
 * Runs under the vault's scan lock and never deletes a stored claim: reading a claim again writes the same set and
 * hash entries. Answers 'busy' while a scan holds the lock, and 'store_unavailable' when the store does not answer
 * or the lock was lost before the write.
 */
export async function resetScanCursor(store: Store, chain: ProofChain): Promise<CursorReset | 'busy' | 'store_unavailable'> {
  const key = keysFor(store, chain).cursor
  const target = chain.history?.scannedThroughBlock ?? chain.deployBlock - 1n
  const ran = await withLock(store, `proof:${chain.chainId}:${chain.vault.toLowerCase()}`, LOCK_MARGIN_MS, async (stillHeld): Promise<CursorReset | 'store_unavailable'> => {
    const before = await readCursorAt(store, key)
    if (before === 'store_unavailable') return before
    if (before === null || before <= target) return { before, after: before }
    if (!(await stillHeld())) return 'store_unavailable'
    try {
      if ((await store.redis.set(key, target.toString())) !== 'OK') return 'store_unavailable'
    } catch {
      return 'store_unavailable'
    }
    const after = await readCursorAt(store, key)
    return after === 'store_unavailable' ? after : { before, after }
  })
  if (!ran.ran) return ran.reason
  return ran.value
}

/** The newest `limit` claims stored for a chain, newest first. */
export async function readRecentClaims(store: Store, chain: ProofChain, limit: number): Promise<Claim[] | 'store_unavailable'> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError('limit must be 1 to 100.')
  let reply: unknown
  try {
    reply = await store.redis.eval(PROOF_SCRIPTS.recent, [keysFor(store, chain).claims], [String(limit)])
  } catch {
    return 'store_unavailable'
  }
  if (!Array.isArray(reply)) return 'store_unavailable'
  return parseClaimPairs(reply)
}

// Claims as the claims set returns them: each member, then its block. Anything out of shape fails the whole read.
function parseClaimPairs(pairs: readonly unknown[]): Claim[] | 'store_unavailable' {
  if (pairs.length % 2 !== 0) return 'store_unavailable'
  const claims: Claim[] = []
  for (let i = 0; i < pairs.length; i += 2) {
    const [giftId = '', recipient = '', txHash = ''] = String(pairs[i]).split(':')
    const block = blockOf(String(pairs[i + 1]))
    if (!DECIMAL.test(giftId) || !isAddress(recipient) || !HASH.test(txHash) || typeof block !== 'bigint') return 'store_unavailable'
    claims.push({ giftId: BigInt(giftId), recipient: getAddress(recipient), txHash: txHash as Hash, block })
  }
  return claims
}

/** The most claims readProofDetails lists for one chain, newest first. */
export const MAX_CLAIM_ROWS = 200
// Both vault contracts refuse a longer token list (MAX_TOKENS in each GiftVault.sol), so a longer reply is not theirs.
const MAX_LISTED_TOKENS = 32
// C36: a symbol is text from a chain, shown as plain text, so it is capped and may hold no control, format or
// unassigned character (Unicode category C), which covers direction overrides.
const SYMBOL = /^[^\p{C}]{1,32}$/u

type ClaimRows = Readonly<{ rows: ClaimRow[]; total: number }>

// The newest stored claims with each gift's sender and the team flags. A sender the store has not cached is read
// from the vault once, then cached with its claim by the same idempotent write the scan uses.
async function claimRows(deps: ProofDeps, chain: ProofChain, team: ReadonlySet<Address>): Promise<ClaimRows> {
  const keys = keysFor(deps.store, chain)
  let reply: unknown
  try {
    reply = await deps.store.redis.eval(PROOF_SCRIPTS.claims, [keys.claims], [String(MAX_CLAIM_ROWS)])
  } catch {
    throw new ProofUnavailable('store_unavailable')
  }
  if (!Array.isArray(reply) || reply.length > 1 + 2 * MAX_CLAIM_ROWS) throw new ProofUnavailable('store_unavailable')
  const total = countOf(reply[0])
  const claims = parseClaimPairs(reply.slice(1))
  if (total === undefined || claims === 'store_unavailable' || claims.length > total) throw new ProofUnavailable('store_unavailable')

  const found = await sendersOf(deps, chain, keys, [...new Set(claims.map((claim) => claim.giftId))])
  if (typeof found === 'string') throw new ProofUnavailable(found === 'store_unavailable' ? 'store_unavailable' : 'chain_unavailable')
  if (found.fetched.length > 0) {
    const fetched = new Set(found.fetched)
    const cached = await writeClaims(deps, keys, claims.filter((claim) => fetched.has(claim.giftId)), found.senders)
    // The senders read are right whether or not they were cached, so the rows still go out; the next call reads again.
    if (cached !== undefined) deps.log?.({ event: 'proof_sender_cache_failed', chainId: chain.chainId })
  }
  const rows = claims.map((claim): ClaimRow => {
    const sender = found.senders.get(claim.giftId) as Address
    return {
      giftId: claim.giftId.toString(),
      recipient: claim.recipient,
      recipientIsTeam: team.has(claim.recipient),
      sender,
      senderIsTeam: team.has(sender),
      txHash: claim.txHash,
      block: claim.block.toString(),
    }
  })
  return { rows, total }
}

function parseTokenList(raw: unknown): Address[] {
  if (!Array.isArray(raw) || raw.length > MAX_LISTED_TOKENS) throw new TypeError('The token list is out of shape.')
  const tokens = raw.map((token: unknown) => {
    if (typeof token !== 'string' || !isAddress(token, { strict: false })) throw new TypeError('A listed token is not an address.')
    return getAddress(token)
  })
  if (new Set(tokens).size !== tokens.length || tokens.includes(zeroAddress)) throw new TypeError('The token list repeats a token or names none.')
  return tokens
}

function parseReserve(token: Address, raw: unknown): Reserve {
  if (!Array.isArray(raw) || raw.length !== 4) throw new TypeError('A token read is out of shape.')
  const [held, owed, symbol, decimals] = raw as unknown[]
  if (typeof held !== 'bigint' || held < 0n || typeof owed !== 'bigint' || owed < 0n) throw new TypeError('A balance is not a whole number.')
  if (typeof symbol !== 'string' || !SYMBOL.test(symbol) || symbol.trim() === '') throw new TypeError('A token symbol is out of shape.')
  if (typeof decimals !== 'number' || !Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) throw new TypeError('A token has no decimals.')
  return { token, symbol, decimals, held: held.toString(), owed: owed.toString(), covered: held >= owed }
}

type ReserveRead = Readonly<{ reserves: Reserve[]; reservesBlock: string; reservesError: boolean }>

// One chain's reserves, every read at one block. A failure or a reply out of shape marks this chain's reserves as
// not read rather than showing part of them; other chains and every claim list are untouched.
async function readReserves(deps: ProofDeps, chain: ProofChain): Promise<ReserveRead> {
  try {
    const reader = chain.reserves
    if (reader === undefined) throw new Error('This chain has no reserve reader.')
    if ((await chain.reader.chainId()) !== chain.chainId) throw new Error('The endpoint is on another chain.')
    // As far behind the latest block as the scan stays, so an endpoint a block or two behind its peers still holds
    // the state, and a short reorganisation never shows.
    const block = (await chain.reader.latestBlock()) - chain.confirmations
    const tokens = parseTokenList(await reader.listedTokens(block))
    const state = tokens.length === 0 ? [] : await reader.tokens(tokens, block)
    if (!Array.isArray(state) || state.length !== tokens.length) throw new TypeError('The token reads do not match the list.')
    return { reserves: tokens.map((token, i) => parseReserve(token, state[i])), reservesBlock: block.toString(), reservesError: false }
  } catch {
    deps.log?.({ event: 'proof_reserves_unread', chainId: chain.chainId })
    return { reserves: [], reservesBlock: '', reservesError: true }
  }
}

// An explorer belongs to a network, not to one vault, so it is found by chain id.
function explorerFor(chainId: number): string {
  return VAULTS.find((vault) => vault.chainId === chainId)?.explorerTx ?? ''
}

/**
 * Everything the proof page lists besides the count. For each chain in `deps.chains`, in order: its newest stored
 * claims (at most MAX_CLAIM_ROWS, newest first) with team flags, how many claims are stored, the explorer base for
 * its transactions, and the vault's reserves read at one block; then the published team list. Claims come from
 * what the scan stored, never a new scan. Team flags compare checksummed addresses, the form the count uses.
 * A chain whose reserves cannot be read has reservesError true and keeps its claims.
 * Throws ProofUnavailable('store_unavailable') when the store does not answer or holds a claim out of shape,
 * ProofUnavailable('chain_unavailable') when a sender the store has not cached cannot be read, and TypeError when
 * `deps.teamList` and `deps.team` name different wallets.
 */
export async function readProofDetails(deps: DetailsDeps): Promise<ProofDetails> {
  const now = deps.now ?? Date.now
  const team = new Set(deps.team.map((address) => getAddress(address)))
  const teamWallets = deps.teamList.map((wallet) => ({ address: getAddress(wallet.address), role: wallet.role, chains: [...wallet.chains] }))
  const published = new Set(teamWallets.map((wallet) => wallet.address))
  // C33: the list the page publishes must be the list the count leaves out, or the page says something untrue.
  if (published.size !== teamWallets.length || published.size !== team.size || ![...team].every((address) => published.has(address))) {
    throw new TypeError('The published team list and the wallets left out of the count differ.')
  }
  const chains = await Promise.all(
    deps.chains.map(async (chain) => {
      const [claims, reserves] = await Promise.all([claimRows(deps, chain, team), readReserves(deps, chain)])
      return {
        chainId: chain.chainId,
        chain: chain.chain,
        vault: chain.vault,
        explorer: explorerFor(chain.chainId),
        claims: claims.rows,
        claimsTotal: claims.total,
        ...reserves,
      }
    }),
  )
  return { chains, teamWallets, asOf: now() }
}

// The chain id each client answers with, asked once per client: an endpoint does not change chains between calls.
function once(read: () => Promise<number>): () => Promise<number> {
  let answer: Promise<number> | undefined
  return () => {
    answer ??= read().catch((error: unknown) => {
      answer = undefined
      throw error
    })
    return answer
  }
}

// The cause chain of an error from viem or boundedFetch, searched for any sign that the reply was too big. A refusal
// of the range itself counts too: endpoints lower their range cap without notice (publicnode went from 50,000
// blocks to 10,000 by 26 November 2026), and halving the range is the answer to both.
const TOO_MANY = /more than \d+ (results|logs)|too many (results|logs)|response size|query returned more than|result window|block range/i
function saysTooLarge(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 6 && typeof current === 'object' && current !== null; depth += 1) {
    const e = current as { name?: unknown; reason?: unknown; details?: unknown; message?: unknown; cause?: unknown }
    if (e.name === 'BoundedFetchError' && e.reason === 'too_large') return true
    if (TOO_MANY.test(`${typeof e.details === 'string' ? e.details : ''} ${typeof e.message === 'string' ? e.message : ''}`)) return true
    current = e.cause
  }
  return false
}

type LogsEndpoint = Readonly<{ chainId: () => Promise<number>; logs: ProofReader['logs'] }>

// Asks each endpoint in turn, each only once it has reported `chainId` itself (C32). A fallback transport would
// report only the last endpoint's error, hiding a first endpoint that said "too large", so they are kept apart.
function logsAcross(chainId: number, endpoints: readonly LogsEndpoint[]): ProofReader['logs'] {
  return async (filter) => {
    let tooLarge = false
    let last: unknown = new Error('No logs endpoint is configured.')
    for (const endpoint of endpoints) {
      try {
        if ((await endpoint.chainId()) !== chainId) throw new Error('A logs endpoint is on another chain.')
        return await endpoint.logs(filter)
      } catch (error) {
        tooLarge ||= saysTooLarge(error)
        last = error
      }
    }
    throw tooLarge ? new ReplyTooLarge() : last
  }
}

function logsFilter(filter: Parameters<ProofReader['logs']>[0]) {
  return { address: filter.address, topics: [filter.topic], fromBlock: numberToHex(filter.fromBlock), toBlock: numberToHex(filter.toBlock) }
}

// One multicall at one block. Per token, in order: the vault's balance of it, what open gifts owe in it, its
// symbol and its decimals. One failing call fails the whole read, so a chain's reserves are never half shown.
async function tokenState(client: Pick<PublicClient, 'multicall'>, vault: Address, vaultAbi: Abi, tokens: readonly Address[], blockNumber: bigint): Promise<readonly unknown[]> {
  const contracts: ContractFunctionParameters[] = tokens.flatMap((token) => [
    { address: token, abi: erc20Abi, functionName: 'balanceOf', args: [vault] },
    { address: vault, abi: vaultAbi, functionName: 'liabilities', args: [token] },
    { address: token, abi: erc20Abi, functionName: 'symbol' },
    { address: token, abi: erc20Abi, functionName: 'decimals' },
  ])
  const results: readonly unknown[] = await client.multicall({ contracts, allowFailure: false, blockNumber })
  return tokens.map((_token, i) => results.slice(4 * i, 4 * i + 4))
}

// The tally's reads on the reserves' client. Each gifts() call is one multicall (batchSize 0 turns off viem's own
// splitting, which would send GIFTS_PER_READ ids as several calls at once), and one failing call fails the tally.
function tallyOn(client: Pick<PublicClient, 'multicall' | 'readContract'>, vault: Address, vaultAbi: Abi, kind: ClaimTally['kind']): ClaimTally {
  return {
    kind,
    nextGiftId: (blockNumber) => client.readContract({ address: vault, abi: vaultAbi, functionName: 'nextGiftId', blockNumber }),
    gifts: (giftIds, blockNumber) =>
      client.multicall({
        contracts: giftIds.map((giftId): ContractFunctionParameters => ({ address: vault, abi: vaultAbi, functionName: 'getGift', args: [giftId] })),
        allowFailure: false,
        blockNumber,
        batchSize: 0,
      }),
  }
}

const baseClaimEvent = getAbiItem({ abi: baseVaultAbi, name: 'GiftClaimed' }) as AbiEvent
const b20ClaimEvent = getAbiItem({ abi: b20GiftVaultAbi, name: 'GiftClaimed' }) as AbiEvent
const bnbClaimEvent = getAbiItem({ abi: bnbVaultAbi, name: 'GiftClaimed' }) as AbiEvent
const bStockClaimEvent = getAbiItem({ abi: bStockGiftVaultAbi, name: 'GiftClaimed' }) as AbiEvent

const BASE_CHAIN_ID = 8453

// One set of Base clients for every Base vault, so both vaults share each endpoint's one chain id check.
type BaseNetwork = Readonly<{ client: ReturnType<typeof makeMainnetClient>; chainId: () => Promise<number>; logs: ProofReader['logs'] }>

function baseNetwork(source: Record<string, string | undefined>): BaseNetwork {
  const env = loadMainnetReadEnv(source)
  const client = makeMainnetClient(env)
  const endpoints = [env.BASE_MAINNET_RPC, env.BASE_MAINNET_RPC_FALLBACK].flatMap((url) => {
    if (url === undefined) return []
    const single = makePublicClient('base', url)
    return [{ chainId: once(() => single.getChainId()), logs: (filter) => single.request({ method: 'eth_getLogs', params: [logsFilter(filter)] }, { retryCount: 0 }) } satisfies LogsEndpoint]
  })
  return { client, chainId: once(() => client.getChainId()), logs: logsAcross(BASE_CHAIN_ID, endpoints) }
}

function baseChain(network: BaseNetwork, vault: Address, deployBlock: bigint, vaultAbi: Abi, claimEvent: AbiEvent): ProofChain {
  const { client } = network
  return {
    chainId: BASE_CHAIN_ID,
    chain: 'Base',
    vault,
    deployBlock,
    confirmations: 10n,
    // Measured 25 November 2026: the Coinbase node answers eth_getLogs over 100,000 blocks, and the public node
    // refuses eth_getLogs at any range. Half the measured range leaves room under the reply size cap.
    maxRange: 50_000n,
    claimEvent,
    reader: {
      chainId: network.chainId,
      latestBlock: () => client.getBlockNumber({ cacheTime: 0 }),
      logs: network.logs,
      gifts: (giftIds) => Promise.all(giftIds.map((giftId) => client.readContract({ address: vault, abi: vaultAbi, functionName: 'getGift', args: [giftId] }))),
    },
    // What open gifts owe is the vault's own liabilities(token), in the first vault and in GiftEscrow alike.
    reserves: {
      listedTokens: (blockNumber) => client.readContract({ address: vault, abi: vaultAbi, functionName: 'listedTokens', blockNumber }),
      tokens: (tokens, blockNumber) => tokenState(client, vault, vaultAbi, tokens, blockNumber),
    },
    // Both Base vaults record each gift's claims in its claimed field.
    tally: tallyOn(client, vault, vaultAbi, 'claimed'),
  }
}

// The first Base vault once its deploy record names one, then the vault new gifts go to.
function baseChains(source: Record<string, string | undefined>): ProofChain[] {
  const network = baseNetwork(source)
  const current = currentVaultOn(BASE_CHAIN_ID)
  if (current === null || current.chainId !== BASE_CHAIN_ID) throw new Error('No Base vault for new gifts is listed.')
  const escrow = baseChain(network, getAddress(current.address), BigInt(current.deployBlock), b20GiftVaultAbi, b20ClaimEvent)
  const deployment = loadMainnetDeployment()
  return deployment === null ? [escrow] : [baseChain(network, deployment.vault, deployment.deployBlock, baseVaultAbi, baseClaimEvent), escrow]
}

const BNB_CHAIN_ID = 56

// One set of BNB clients for every BNB vault (the logs endpoint, the archive node and the official node), so both
// vaults share each endpoint's one chain id check.
function bnbNetwork(source: Record<string, string | undefined>) {
  const setting = source.BNB_LOGS_RPC
  const url = setting === undefined || setting === '' ? DEFAULT_BNB_LOGS_RPC : setting
  let parsed: URL | undefined
  try {
    parsed = new URL(url)
  } catch {
    parsed = undefined
  }
  if (parsed?.protocol !== 'https:') throw new Error('BNB_LOGS_RPC must be an https URL.')

  const bounded = { timeout: 10_000, fetchFn: boundedFetch }
  const client = createPublicClient({ chain: bsc, transport: http(url, { ...bounded, retryCount: 0 }), batch: { multicall: true } })
  const archive = createPublicClient({ chain: bsc, transport: http(BNB_ARCHIVE_RPC, { ...bounded, retryCount: 1 }) })
  const official = createPublicClient({ chain: bsc, transport: http(DEFAULT_BSC_RPC_URL, { ...bounded, retryCount: 1 }) })
  const chainId = once(() => client.getChainId())
  const confirm: ReceiptReader = {
    chainId: once(() => official.getChainId()),
    receipt: (hash) => official.request({ method: 'eth_getTransactionReceipt', params: [hash] }),
  }
  const logs = logsAcross(BNB_CHAIN_ID, [{ chainId, logs: (filter) => client.request({ method: 'eth_getLogs', params: [logsFilter(filter)] }) }])
  return { client, chainId, logs, archive, archiveChainId: once(() => archive.getChainId()), confirm }
}

type BnbNetwork = ReturnType<typeof bnbNetwork>

function bnbChain(network: BnbNetwork, vault: Address, deployBlock: bigint, vaultAbi: Abi, claimEvent: AbiEvent, tallyKind: ClaimTally['kind']): ProofChain {
  const { client } = network
  return {
    chainId: BNB_CHAIN_ID,
    chain: 'BNB Chain',
    vault,
    deployBlock,
    confirmations: 15n,
    maxRange: 5_000n,
    logsWindow: BNB_LOGS_WINDOW,
    claimEvent,
    reader: {
      chainId: network.chainId,
      latestBlock: () => client.getBlockNumber({ cacheTime: 0 }),
      logs: network.logs,
      gifts: (giftIds) => Promise.all(giftIds.map((giftId) => client.readContract({ address: vault, abi: vaultAbi, functionName: 'getGift', args: [giftId] }))),
    },
    confirm: network.confirm,
    // Both BNB vaults keep their own liabilities(token), the sum of open gift amounts per token (GiftVault.sol in
    // chains/bnb/contracts, GiftEscrow.sol in chains/vault-core), raised when a gift is made and lowered when it
    // pays out or goes back. So what is owed is that view, the same as on Base, and no gift is read one by one.
    reserves: {
      listedTokens: (blockNumber) => client.readContract({ address: vault, abi: vaultAbi, functionName: 'listedTokens', blockNumber }),
      tokens: (tokens, blockNumber) => tokenState(client, vault, vaultAbi, tokens, blockNumber),
    },
    tally: tallyOn(client, vault, vaultAbi, tallyKind),
  }
}

// The first BNB vault with its rebuilt claims history and the archive reader that bridges it to the logs window,
// then the vault new gifts go to. That one needs neither: it went up inside the logs window, so its scan starts at
// its deploy block where the logs endpoint still answers, and stays inside the window while it keeps running.
function bnbChains(source: Record<string, string | undefined>): ProofChain[] {
  const network = bnbNetwork(source)
  const record = vaultOn('BNB Chain')
  if (record === undefined || record.chainId !== BNB_CHAIN_ID || !record.live) throw new Error('No live BNB Chain vault is listed.')
  const vault = getAddress(record.address)
  const deployBlock = BigInt(record.deployBlock)
  const { archive } = network
  const first: ProofChain = {
    // Its gifts are single-slot, so a gift's state says whether its one claim happened.
    ...bnbChain(network, vault, deployBlock, bnbVaultAbi, bnbClaimEvent, 'state'),
    history: parseClaimsHistory(historyFile, { chainId: BNB_CHAIN_ID, address: vault, deployBlock }),
    archive: {
      chainId: network.archiveChainId,
      nextGiftId: (blockNumber) => archive.readContract({ address: vault, abi: bnbVaultAbi, functionName: 'nextGiftId', blockNumber }),
    },
  }
  const current = currentVaultOn(BNB_CHAIN_ID)
  if (current === null || current.chainId !== BNB_CHAIN_ID) throw new Error('No BNB Chain vault for new gifts is listed.')
  return [first, bnbChain(network, getAddress(current.address), BigInt(current.deployBlock), bStockGiftVaultAbi, bStockClaimEvent, 'claimed')]
}

function log(line: Readonly<Record<string, string | number>>): void {
  console.log(JSON.stringify(line))
}

let built: DetailsDeps | undefined

/**
 * The live wiring, built once per server instance: the store, then every Moi vault in this order: the first BNB
 * Chain vault (with the rebuilt claims history), the BNB Chain vault new gifts go to (both read through
 * BNB_LOGS_RPC, default DEFAULT_BNB_LOGS_RPC), the first Base mainnet vault once its deploy record names one, and
 * the Base vault new gifts go to; then the published team list. Throws naming a missing or malformed setting,
 * never its value, and when either chain lists no vault for new gifts.
 */
export function proofDeps(source: Record<string, string | undefined> = process.env): DetailsDeps {
  if (built !== undefined) return built
  const bnb = bnbChains(source)
  const base = baseChains(source)
  built = {
    store: makeStore(loadStoreEnv(source)),
    chains: [...bnb, ...base],
    team: TEAM_WALLETS,
    teamList: TEAM_LIST,
    log,
  }
  return built
}
