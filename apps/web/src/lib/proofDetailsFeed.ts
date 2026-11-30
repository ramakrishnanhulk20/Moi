// What the proof page reads from the server besides the home page's number: the count with a line per chain, and
// the list of every opening with each vault's holdings and the team's wallets. Every reply is read strictly. A
// reply with anything out of shape is an error as a whole, so the page never shows a guessed or half-read value.

import { vaultByAddress } from './vaults.ts'

const MOST_PEOPLE = 10_000_000
const MOST_CLAIMS = 100_000_000
const MOST_CHAINS = 8
// The server lists at most 200 openings per chain.
const MOST_CLAIM_ROWS = 200
// Both vault contracts refuse a longer token list.
const MOST_RESERVES = 32
const MOST_TEAM_WALLETS = 64
// The most places a share count may have: sharesText throws beyond it.
const MOST_DECIMALS = 36

const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const HASH = /^0x[0-9a-fA-F]{64}$/
// Block numbers and gift numbers, written as decimal text because they can pass what a number holds exactly.
const COUNTER = /^(0|[1-9][0-9]{0,19})$/
// A token amount: any whole number a 256-bit balance can hold.
const AMOUNT = /^(0|[1-9][0-9]{0,77})$/
// Text from a chain or a file is shown as plain text: no control, format or unassigned character, which also
// rules out direction overrides.
const PLAIN = /^[^\p{C}]+$/u
const REASON = /^[a-z_]{1,32}$/
// A prefix a transaction's hash is added to: an https address on a plain host, ending in a slash.
const EXPLORER = /^https:\/\/[a-z0-9.-]{1,100}\/[a-z0-9/_-]{0,60}$/i

// The chain names the team list uses, and how a page writes them.
const TEAM_CHAINS: ReadonlyMap<string, string> = new Map([
  ['base', 'Base'],
  ['bnb', 'BNB Chain'],
])

/** One chain's line in the count. */
export type ProofChainCount = Readonly<{
  chainId: number
  chain: string
  vault: string
  /** People who received a gift on this chain, the team's own wallets left out. */
  people: number
  /** How many of those received at least one gift the team sent. */
  peopleFromTeamGifts: number
  /** Openings counted on this chain, team wallets included. */
  claims: number
  /** Every opening up to this block is counted. A decimal string. */
  scannedTo: string
  /** The newest block the chain reported. A decimal string. */
  latest: string
  complete: boolean
  reason?: string
}>

/**
 * The count: the total, and a line per vault. A chain with two vaults has two lines. `peopleFromTeamGifts` is
 * counted across every vault at once, so a person reached in two vaults is one, and it is never above `people`.
 */
export type ProofCount = Readonly<{
  people: number
  peopleFromTeamGifts: number
  teamWallets: number
  asOf: number
  chains: readonly ProofChainCount[]
}>

/** The count's reply: ready, or not readable. */
export type ProofCountRead = ({ state: 'ready' } & ProofCount) | { state: 'error' }

/** One opening: a gift opened by a wallet, with the transaction that did it. */
export type ProofClaim = Readonly<{
  giftId: string
  recipient: string
  recipientIsTeam: boolean
  sender: string
  senderIsTeam: boolean
  txHash: string
  /** A decimal string. */
  block: string
}>

/** What a vault holds of one stock against what its unopened gifts owe, both in the token's smallest unit. */
export type ProofReserve = Readonly<{ token: string; symbol: string; decimals: number; held: string; owed: string; covered: boolean }>

/** One chain's openings and holdings. */
export type ProofChainDetails = Readonly<{
  chainId: number
  chain: string
  vault: string
  /** Where a transaction on this chain is looked up: this, then the transaction's hash. */
  explorer: string
  /** The newest openings, newest first. */
  claims: readonly ProofClaim[]
  /** Every opening stored, those past the list included. */
  claimsTotal: number
  reserves: readonly ProofReserve[]
  /** The one block every holding was read at. Empty when the holdings could not be read. */
  reservesBlock: string
  reservesError: boolean
}>

/** A wallet Moi itself uses. `chains` holds the words a page shows, such as "BNB Chain". */
export type ProofTeamWallet = Readonly<{ address: string; role: string; chains: readonly string[] }>

export type ProofDetails = Readonly<{ chains: readonly ProofChainDetails[]; teamWallets: readonly ProofTeamWallet[]; asOf: number }>

/** The details' reply: ready, or not readable. */
export type ProofDetailsRead = ({ state: 'ready' } & ProofDetails) | { state: 'error' }

/** Both replies, each read on its own, so one failing leaves the other usable. */
export type ProofPageRead = Readonly<{ count: ProofCountRead; details: ProofDetailsRead }>

const COUNT_ERROR: ProofCountRead = Object.freeze({ state: 'error' })
const DETAILS_ERROR: ProofDetailsRead = Object.freeze({ state: 'error' })

type Fields = Record<string, unknown>

function fieldsOf(value: unknown): Fields | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : undefined
}

function whole(value: unknown, most: number): value is number {
  // JSON can carry a negative zero, which would print as "-0".
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= most && !Object.is(value, -0)
}

function plain(value: unknown, longest: number): value is string {
  return typeof value === 'string' && value.length <= longest && PLAIN.test(value) && value.trim() !== ''
}

function address(value: unknown): value is string {
  return typeof value === 'string' && ADDRESS.test(value)
}

function counter(value: unknown): value is string {
  return typeof value === 'string' && COUNTER.test(value)
}

function chainIdOf(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function timeOf(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

// A vault is named by its chain and its address together, because two vaults share a chain id.
function vaultKey(line: { chainId: number; vault: string }): string {
  return `${line.chainId}:${line.vault.toLowerCase()}`
}

function chainCount(entry: unknown): ProofChainCount | undefined {
  const fields = fieldsOf(entry)
  if (fields === undefined) return undefined
  const { chainId, chain, vault, people, peopleFromTeamGifts, claims, scannedTo, latest, complete, reason } = fields
  if (!chainIdOf(chainId) || !plain(chain, 40) || !address(vault)) return undefined
  if (vaultByAddress(chainId, vault) === null) return undefined
  if (!whole(people, MOST_PEOPLE) || !whole(peopleFromTeamGifts, MOST_PEOPLE) || peopleFromTeamGifts > people) return undefined
  if (!whole(claims, MOST_CLAIMS) || !counter(scannedTo) || !counter(latest) || typeof complete !== 'boolean') return undefined
  if (reason !== undefined && (typeof reason !== 'string' || !REASON.test(reason))) return undefined
  return { chainId, chain, vault, people, peopleFromTeamGifts, claims, scannedTo, latest, complete, ...(reason === undefined ? {} : { reason }) }
}

/**
 * The count in the server's reply, or an error when the reply is not a count. Every number must be a whole
 * number in range, every address 0x and 40 hex digits, every block number decimal text, every line a vault Moi
 * lists, no vault on two lines, and team-gift people, in a line or in the total, never above the people they are
 * part of. Anything else makes the whole reply an error.
 */
export function readProofCountReply(reply: unknown): ProofCountRead {
  const fields = fieldsOf(reply)
  if (fields === undefined) return COUNT_ERROR
  const { chains, people, peopleFromTeamGifts, teamWallets, asOf } = fields
  if (!Array.isArray(chains) || chains.length > MOST_CHAINS) return COUNT_ERROR
  if (!whole(people, MOST_PEOPLE) || !whole(teamWallets, MOST_TEAM_WALLETS) || !timeOf(asOf)) return COUNT_ERROR
  if (!whole(peopleFromTeamGifts, MOST_PEOPLE) || peopleFromTeamGifts > people) return COUNT_ERROR
  const read: ProofChainCount[] = []
  for (const entry of chains as unknown[]) {
    const line = chainCount(entry)
    if (line === undefined) return COUNT_ERROR
    read.push(line)
  }
  if (new Set(read.map(vaultKey)).size !== read.length) return COUNT_ERROR
  return { state: 'ready', people, peopleFromTeamGifts, teamWallets, asOf, chains: read }
}

function claimRow(entry: unknown): ProofClaim | undefined {
  const fields = fieldsOf(entry)
  if (fields === undefined) return undefined
  const { giftId, recipient, recipientIsTeam, sender, senderIsTeam, txHash, block } = fields
  if (!counter(giftId) || !address(recipient) || !address(sender) || !counter(block)) return undefined
  if (typeof recipientIsTeam !== 'boolean' || typeof senderIsTeam !== 'boolean') return undefined
  if (typeof txHash !== 'string' || !HASH.test(txHash)) return undefined
  return { giftId, recipient, recipientIsTeam, sender, senderIsTeam, txHash, block }
}

function reserveRow(entry: unknown): ProofReserve | undefined {
  const fields = fieldsOf(entry)
  if (fields === undefined) return undefined
  const { token, symbol, decimals, held, owed, covered } = fields
  if (!address(token) || !plain(symbol, 32) || !whole(decimals, MOST_DECIMALS)) return undefined
  if (typeof held !== 'string' || !AMOUNT.test(held) || typeof owed !== 'string' || !AMOUNT.test(owed)) return undefined
  // "Covered" must say what the two amounts say, or the page would call a short vault covered.
  if (typeof covered !== 'boolean' || covered !== (BigInt(held) >= BigInt(owed))) return undefined
  return { token, symbol, decimals, held, owed, covered }
}

function listOf<Item>(value: unknown, most: number, read: (entry: unknown) => Item | undefined): Item[] | undefined {
  if (!Array.isArray(value) || value.length > most) return undefined
  const items: Item[] = []
  for (const entry of value as unknown[]) {
    const item = read(entry)
    if (item === undefined) return undefined
    items.push(item)
  }
  return items
}

function chainDetails(entry: unknown): ProofChainDetails | undefined {
  const fields = fieldsOf(entry)
  if (fields === undefined) return undefined
  const { chainId, chain, vault, explorer, claims, claimsTotal, reserves, reservesBlock, reservesError } = fields
  if (!chainIdOf(chainId) || !plain(chain, 40) || !address(vault)) return undefined
  if (vaultByAddress(chainId, vault) === null) return undefined
  if (typeof explorer !== 'string' || !EXPLORER.test(explorer)) return undefined
  if (!whole(claimsTotal, MOST_CLAIMS) || typeof reservesError !== 'boolean') return undefined
  const rows = listOf(claims, MOST_CLAIM_ROWS, claimRow)
  const held = listOf(reserves, MOST_RESERVES, reserveRow)
  if (rows === undefined || held === undefined || rows.length > claimsTotal) return undefined
  // A chain whose holdings were not read has no list and no block, and a chain whose holdings were read has a block.
  if (reservesError) {
    if (reservesBlock !== '' || held.length > 0) return undefined
    return { chainId, chain, vault, explorer, claims: rows, claimsTotal, reserves: held, reservesBlock: '', reservesError }
  }
  if (!counter(reservesBlock)) return undefined
  return { chainId, chain, vault, explorer, claims: rows, claimsTotal, reserves: held, reservesBlock, reservesError }
}

function teamWallet(entry: unknown): ProofTeamWallet | undefined {
  const fields = fieldsOf(entry)
  if (fields === undefined) return undefined
  const { address: wallet, role, chains } = fields
  if (!address(wallet) || !plain(role, 80)) return undefined
  if (!Array.isArray(chains) || chains.length === 0 || chains.length > TEAM_CHAINS.size) return undefined
  const words: string[] = []
  for (const name of chains as unknown[]) {
    const word = typeof name === 'string' ? TEAM_CHAINS.get(name) : undefined
    if (word === undefined || words.includes(word)) return undefined
    words.push(word)
  }
  return { address: wallet, role, chains: words }
}

/**
 * The details in the server's reply, or an error when the reply is not the details. Addresses must be 0x and 40
 * hex digits, every line a vault Moi lists and no vault on two lines, hashes 0x and 64 hex digits, counts whole
 * numbers in range, text capped and free of control characters, and each holding's "covered" must agree with its
 * two amounts. Anything else makes the whole reply an error.
 */
export function readProofDetailsReply(reply: unknown): ProofDetailsRead {
  const fields = fieldsOf(reply)
  if (fields === undefined) return DETAILS_ERROR
  const { chains, teamWallets, asOf } = fields
  if (!timeOf(asOf)) return DETAILS_ERROR
  const read = listOf(chains, MOST_CHAINS, chainDetails)
  const team = listOf(teamWallets, MOST_TEAM_WALLETS, teamWallet)
  if (read === undefined || team === undefined) return DETAILS_ERROR
  if (new Set(read.map(vaultKey)).size !== read.length) return DETAILS_ERROR
  if (new Set(team.map((wallet) => wallet.address.toLowerCase())).size !== team.length) return DETAILS_ERROR
  return { state: 'ready', chains: read, teamWallets: team, asOf }
}

/** How a page names a vault: the chain, then "new vault" for a version 3 vault or "first vault" for any other Moi vault. */
export function vaultName(chainId: number, vault: string): string {
  const record = vaultByAddress(chainId, vault)
  if (record === null) return 'A vault Moi does not list'
  return `${record.chain}, ${record.generation === 'v3' ? 'new vault' : 'first vault'}`
}

// One route's reply as JSON, or null for any failure: a refusal, a body that is not JSON, a network error.
async function fetchReply(path: string): Promise<unknown> {
  try {
    const response = await fetch(path, { headers: { accept: 'application/json' } })
    if (!response.ok) return null
    return (await response.json()) as unknown
  } catch {
    return null
  }
}

/** Asks both routes at once and reads each reply on its own. Any failure is an error for that route, never a value. */
export async function fetchProofPage(): Promise<ProofPageRead> {
  const [count, details] = await Promise.all([fetchReply('/api/proof'), fetchReply('/api/proof/details')])
  return { count: readProofCountReply(count), details: readProofDetailsReply(details) }
}
