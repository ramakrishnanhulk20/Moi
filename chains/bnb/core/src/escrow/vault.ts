import { decodeEventLog, toEventSelector, zeroAddress, type Address, type DecodeEventLogReturnType, type Hex, type PublicClient } from 'viem'
import { parseAddress, vaultByAddress } from '@moi/escrow/registry'
import { giftState, type GiftState } from '@moi/escrow/state'
import { CHAIN_ID } from '../chain.ts'
import { bStockGiftVaultAbi } from './abi.ts'

// Typed reads of BNB Chain's version 3 vault, BStockGiftVault. The first BNB vault on the same chain shares getGift,
// claim and GiftClaimed but not their shapes: its Gift is token, sender, claimKey, expiry, state, amount, note, and
// its GiftClaimed has three fields where v3's has five. Read with this ABI it would hand back wrong fields, so a
// reader is only ever made for a vault the registry lists as version 3 on BNB Chain. Only plain strings, numbers and
// bigints cross into @moi/escrow, because that package runs its own viem copy.

/** The v3 Gift record (GiftEscrow.Gift), with its state named for a version 3 vault. */
export type EscrowGift = Readonly<{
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

/** An approver change waiting to take effect. */
export type PendingApprover = Readonly<{ next: Address; effectiveAt: bigint }>

/** The vault events the site and server act on, the same set as Base. The vault emits others (TokenListed, Paused) this does not decode. */
export const ESCROW_EVENT_NAMES = Object.freeze([
  'GiftCreated',
  'GiftBought',
  'GiftClaimed',
  'GiftDeclined',
  'GiftTakenBack',
  'DropClosed',
  'GiftRefunded',
  'ApproverHalted',
  'ApproverChanged',
] as const)

export type EscrowEventName = (typeof ESCROW_EVENT_NAMES)[number]

/** One decoded event: its name and its arguments, typed from the generated ABI. */
export type EscrowEvent = DecodeEventLogReturnType<typeof bStockGiftVaultAbi, EscrowEventName>

/** A log as viem's getLogs and transaction receipts return it. */
export type VaultLog = Readonly<{ address: string; topics: readonly Hex[]; data: Hex; removed?: boolean | undefined }>

// Lowercase, as toEventSelector returns them; a log's topic is lowercased before it is looked up here.
const ESCROW_EVENT_TOPICS: ReadonlySet<string> = new Set(
  bStockGiftVaultAbi.flatMap((item) =>
    item.type === 'event' && (ESCROW_EVENT_NAMES as readonly string[]).includes(item.name) ? [toEventSelector(item)] : [],
  ),
)
// A regenerated ABI that lost one of these events must stop the module loading, not quietly decode fewer.
if (ESCROW_EVENT_TOPICS.size !== ESCROW_EVENT_NAMES.length) {
  throw new Error('The generated BStockGiftVault ABI is missing a vault event this module decodes.')
}

function isEscrowEvent(event: DecodeEventLogReturnType<typeof bStockGiftVaultAbi>): event is EscrowEvent {
  return (ESCROW_EVENT_NAMES as readonly string[]).includes(event.eventName ?? '')
}

const UINT256_LIMIT = 1n << 256n

function requireAddress(value: unknown, what: string): Address {
  const parsed = parseAddress(value)
  if (parsed === null) throw new TypeError(`The ${what} is not an address, or its checksum is wrong.`)
  return parsed
}

function requireGiftId(giftId: bigint): bigint {
  if (typeof giftId !== 'bigint' || giftId < 0n || giftId >= UINT256_LIMIT) {
    throw new RangeError('The gift id must be a whole number that fits in uint256.')
  }
  return giftId
}

/**
 * The typed reads of the version 3 BNB vault at `vault`, through `client`. Every read is one eth_call at the
 * client's block (the latest unless the client pins one) and goes to this vault only. Throws, before any request,
 * unless the client names BNB Chain (56) and the registry lists `vault` there as a version 3 vault; a mixed-case
 * address with a wrong checksum is no vault at all. Every address argument goes through the registry's one parser
 * and every gift id must fit uint256, both checked before the request. Does not ask the RPC which chain it is on:
 * callers check that once with assertChain.
 */
export function escrowVault(client: PublicClient, vault: string) {
  const chainId = client.chain?.id
  const record = chainId === CHAIN_ID ? vaultByAddress(chainId, vault) : null
  if (chainId !== CHAIN_ID || record === null || record.generation !== 'v3') {
    throw new Error(`${String(vault)} is not a version 3 Moi vault on BNB Chain, or the client names another chain.`)
  }
  const address = record.address
  const abi = bStockGiftVaultAbi

  return Object.freeze({
    chainId,
    address,

    /**
     * The gift record for `giftId`. An id never created comes back with state None. Throws RangeError for a state
     * number a version 3 vault does not have, so an unknown state is never read as any known one.
     */
    async getGift(giftId: bigint): Promise<EscrowGift> {
      const gift = await client.readContract({ address, abi, functionName: 'getGift', args: [requireGiftId(giftId)] })
      return Object.freeze({
        sender: gift.sender,
        token: gift.token,
        claimKey: gift.claimKey,
        gateToken: gift.gateToken,
        amountPerSlot: gift.amountPerSlot,
        gateMin: gift.gateMin,
        opensAt: gift.opensAt,
        expiry: gift.expiry,
        slots: gift.slots,
        claimed: gift.claimed,
        state: giftState('v3', gift.state),
        note: gift.note,
      })
    },

    /** The epoch every claim approval must be signed for at this block (V3-C13, V3-C80). */
    async approvalEpoch(): Promise<bigint> {
      return client.readContract({ address, abi, functionName: 'approvalEpoch' })
    },

    /** Whether claims are stopped at this block (V3-C80). Pause never stops a claim; only this does. */
    async approverStopped(): Promise<boolean> {
      return client.readContract({ address, abi, functionName: 'approverStopped' })
    },

    /** The approver whose signature claims and purchases need at this block, after any change now in effect. */
    async approver(): Promise<Address> {
      return client.readContract({ address, abi, functionName: 'approver' })
    },

    /**
     * The approver change still waiting, or null when none is. Throws when the vault answers with only one of the
     * two halves set, which it never does, so a broken answer is never read as "no change".
     */
    async pendingApprover(): Promise<PendingApprover | null> {
      const [next, effectiveAt] = await client.readContract({ address, abi, functionName: 'pendingApprover' })
      if (next === zeroAddress && effectiveAt === 0n) return null
      if (next === zeroAddress || effectiveAt === 0n) throw new Error('The vault returned a half-empty pending approver.')
      return Object.freeze({ next, effectiveAt })
    },

    /** Whether `recipient` has already been paid a slot of `giftId` (V3-C2). */
    async hasClaimed(giftId: bigint, recipient: string): Promise<boolean> {
      const args = [requireGiftId(giftId), requireAddress(recipient, 'recipient')] as const
      return client.readContract({ address, abi, functionName: 'hasClaimed', args })
    },

    /** Slots still claimable: slots minus claimed while the gift is open, otherwise zero. */
    async slotsLeft(giftId: bigint): Promise<number> {
      return client.readContract({ address, abi, functionName: 'slotsLeft', args: [requireGiftId(giftId)] })
    },

    /** What open gifts are owed in `token`, in raw token units (V3-C1). */
    async liabilities(token: string): Promise<bigint> {
      return client.readContract({ address, abi, functionName: 'liabilities', args: [requireAddress(token, 'token')] })
    },

    /** Whether claim key `key` was ever used by a gift in this vault (V3-C15). */
    async keyUsed(key: string): Promise<boolean> {
      return client.readContract({ address, abi, functionName: 'keyUsed', args: [requireAddress(key, 'claim key')] })
    },

    /** Unix time in seconds after which no gift may expire. Fixed at deployment. */
    async serviceEnd(): Promise<bigint> {
      return client.readContract({ address, abi, functionName: 'serviceEnd' })
    },

    /** Every token new gifts may use, in list order. */
    async listedTokens(): Promise<readonly Address[]> {
      return client.readContract({ address, abi, functionName: 'listedTokens' })
    },

    /** Whether new gifts may use `token`. Claims and every way back never read it (V3-C7). */
    async isListed(token: string): Promise<boolean> {
      return client.readContract({ address, abi, functionName: 'isListed', args: [requireAddress(token, 'token')] })
    },

    /** The bStock proxy code hash a token must have to be listed or treated as a stock (V3-C37). Fixed at deployment. */
    async stockCodehash(): Promise<Hex> {
      return client.readContract({ address, abi, functionName: 'stockCodehash' })
    },

    /** Whether new gifts and purchases are paused. Claims and every way back keep working while paused (V3-C7). */
    async paused(): Promise<boolean> {
      return client.readContract({ address, abi, functionName: 'paused' })
    },

    /** The owner, who can pause new gifts, list tokens and stop or change the approver, but never move owed stock. */
    async owner(): Promise<Address> {
      return client.readContract({ address, abi, functionName: 'owner' })
    },

    /**
     * `log` decoded as one of ESCROW_EVENT_NAMES, or null for a log this vault did not emit, a log removed by a
     * reorganisation, a log with no topics and any other event, the first BNB vault's three-field GiftClaimed
     * included (it has another topic). Anyone can emit a log shaped like the vault's, so the emitting address
     * decides, compared after the registry's own address parser. Throws for a log from this vault that carries one
     * of these events' topics but does not decode as it, so such a log is never skipped as someone else's.
     */
    decodeEvent(log: VaultLog): EscrowEvent | null {
      if (log.removed === true || parseAddress(log.address) !== address) return null
      const [signature, ...rest] = log.topics
      if (typeof signature !== 'string') return null
      // viem matches the event by the exact topic string, so the decoder is handed the same lowercased topic.
      const topic = signature.toLowerCase() as Hex
      if (!ESCROW_EVENT_TOPICS.has(topic)) return null
      const decoded = decodeEventLog({ abi, topics: [topic, ...rest], data: log.data, strict: true })
      return isEscrowEvent(decoded) ? decoded : null
    },
  })
}

export type EscrowVault = ReturnType<typeof escrowVault>
