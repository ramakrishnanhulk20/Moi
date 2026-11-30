import { decodeEventLog, toEventSelector, zeroAddress, type Address, type DecodeEventLogReturnType, type Hex } from 'viem'
import { base, baseSepolia } from 'viem/chains'
import { parseAddress, vaultByAddress } from '@moi/escrow/registry'
import { giftState, type GiftState } from '@moi/escrow/state'
import type { GiftTerms } from '@moi/escrow/typedData'
import type { ChainReader } from '../chain.ts'
import { b20GiftVaultAbi } from './abi.ts'

// Typed reads of Base's version 3 vault, B20GiftVault. The old vault on the same chain shares most function names
// but not the shapes: its Gift starts with token where v3 starts with sender, and its state 4 is Closed where v3's is
// TakenBack. Read with this ABI, an old vault would hand back swapped fields and misnamed states without any error,
// so a reader is only ever made for a vault the registry lists as version 3 on Base.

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

/** The vault events the site and server act on. The vault emits others (TokenListed, Paused) this does not decode. */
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
export type EscrowEvent = DecodeEventLogReturnType<typeof b20GiftVaultAbi, EscrowEventName>

/** A log as viem's getLogs and transaction receipts return it. */
export type VaultLog = Readonly<{ address: string; topics: readonly Hex[]; data: Hex; removed?: boolean | undefined }>

const BASE_CHAIN_IDS: readonly number[] = [base.id, baseSepolia.id]

// Lowercase, as toEventSelector returns them; a log's topic is lowercased before it is looked up here.
const ESCROW_EVENT_TOPICS: ReadonlySet<string> = new Set(
  b20GiftVaultAbi.flatMap((item) =>
    item.type === 'event' && (ESCROW_EVENT_NAMES as readonly string[]).includes(item.name) ? [toEventSelector(item)] : [],
  ),
)
// A regenerated ABI that lost one of these events must stop the module loading, not quietly decode fewer.
if (ESCROW_EVENT_TOPICS.size !== ESCROW_EVENT_NAMES.length) {
  throw new Error('The generated B20GiftVault ABI is missing a vault event this module decodes.')
}

function isEscrowEvent(event: DecodeEventLogReturnType<typeof b20GiftVaultAbi>): event is EscrowEvent {
  return (ESCROW_EVENT_NAMES as readonly string[]).includes(event.eventName ?? '')
}

/**
 * The typed reads of the version 3 Base vault at `vault`, through `client`. Every read is one eth_call at the
 * client's block (the latest, unless the client pins one the way approver.ts does) and goes to this vault only.
 * Throws, before any request, unless the client names a Base chain and the registry lists `vault` there as a
 * version 3 vault; a mixed-case address with a wrong checksum is no vault at all.
 * Does not ask the RPC which chain it is on: callers check that once with assertChainId (C32).
 */
export function escrowVault(client: ChainReader, vault: Address) {
  const chainId = client.chain?.id
  const record = chainId === undefined ? null : vaultByAddress(chainId, vault)
  if (chainId === undefined || record === null || record.generation !== 'v3' || !BASE_CHAIN_IDS.includes(chainId)) {
    throw new Error(`${String(vault)} is not a version 3 Moi vault on a Base network this client names.`)
  }
  const address = record.address

  return Object.freeze({
    chainId,
    address,

    /**
     * The gift record for `giftId`. An id never created comes back with state None. Throws RangeError for a state
     * number a version 3 vault does not have, so an unknown state is never read as any known one.
     */
    async getGift(giftId: bigint): Promise<EscrowGift> {
      const gift = await client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'getGift', args: [giftId] })
      return {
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
      }
    },

    /** The epoch every claim approval must be signed for at this block. It moves on every stop and approver change. */
    async approvalEpoch(): Promise<bigint> {
      return client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'approvalEpoch' })
    },

    /** Whether claims are stopped at this block. Pause never stops a claim; only this does. */
    async approverStopped(): Promise<boolean> {
      return client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'approverStopped' })
    },

    /** The approver whose signature claims and purchases need at this block, after any change now in effect. */
    async approver(): Promise<Address> {
      return client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'approver' })
    },

    /**
     * The approver change still waiting, or null when none is. Throws if the vault reports a time with no approver,
     * which the vault never does, so a broken answer is not read as "no change".
     */
    async pendingApprover(): Promise<PendingApprover | null> {
      const [next, effectiveAt] = await client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'pendingApprover' })
      if (next === zeroAddress) {
        if (effectiveAt !== 0n) throw new Error('The vault reports an approver change time with no approver.')
        return null
      }
      return { next, effectiveAt }
    },

    /** Whether `recipient` has already been paid a slot of `giftId`. */
    async hasClaimed(giftId: bigint, recipient: Address): Promise<boolean> {
      return client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'hasClaimed', args: [giftId, recipient] })
    },

    /** Slots still claimable: slots minus claimed while the gift is open, otherwise zero. */
    async slotsLeft(giftId: bigint): Promise<number> {
      return client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'slotsLeft', args: [giftId] })
    },

    /** What open gifts are owed in `token`, in raw token units. */
    async liabilities(token: Address): Promise<bigint> {
      return client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'liabilities', args: [token] })
    },

    /** Whether claim key `key` was ever used by a gift in this vault. */
    async keyUsed(key: Address): Promise<boolean> {
      return client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'keyUsed', args: [key] })
    },

    /** The route a purchase of `token` is signed for: the hash of its listed pool's tick spacing. */
    async poolRoute(token: Address): Promise<Hex> {
      return client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'poolRoute', args: [token] })
    },

    /** The tick spacing of `token`'s listed Aero USDC pool, or zero for a token that is not listed. */
    async tickSpacingOf(token: Address): Promise<number> {
      return client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'tickSpacingOf', args: [token] })
    },

    /** The USDC authorization nonce the vault builds for one purchase, bound to this chain and this vault. */
    async buyNonce(terms: Hex, amountIn: bigint, minStockOut: bigint, route: Hex, deadline: bigint): Promise<Hex> {
      return client.readContract({
        address,
        abi: b20GiftVaultAbi,
        functionName: 'buyNonce',
        args: [terms, amountIn, minStockOut, route, deadline],
      })
    },

    /** The vault's own termsHash of `terms` and `note`, the `terms` every purchase signature carries. */
    async termsHash(terms: GiftTerms, note: Hex): Promise<Hex> {
      const { token, slots, opensAt, expiry, gateToken, gateMin, claimKey } = terms
      return client.readContract({
        address,
        abi: b20GiftVaultAbi,
        functionName: 'termsHash',
        args: [{ token, slots, opensAt, expiry, gateToken, gateMin, claimKey }, note],
      })
    },

    /** Unix time in seconds after which no gift may expire. Fixed at deployment. */
    async serviceEnd(): Promise<bigint> {
      return client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'serviceEnd' })
    },

    /** Every token new gifts may use, in list order. */
    async listedTokens(): Promise<readonly Address[]> {
      return client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'listedTokens' })
    },

    /** Whether new gifts and purchases are paused. Claims and every way back keep working while paused. */
    async paused(): Promise<boolean> {
      return client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'paused' })
    },

    /** The owner, who can pause new gifts, list tokens and stop or change the approver, but never move owed stock. */
    async owner(): Promise<Address> {
      return client.readContract({ address, abi: b20GiftVaultAbi, functionName: 'owner' })
    },

    /**
     * `log` decoded as one of ESCROW_EVENT_NAMES, or null for a log this vault did not emit, a log removed by a
     * reorganisation, a log with no topics and any other vault event. Anyone can emit a log shaped like the vault's,
     * so the emitting address decides, compared after the registry's own address parser. Throws for a log from this
     * vault that carries one of these events' topics but does not decode as it.
     */
    decodeEvent(log: VaultLog): EscrowEvent | null {
      if (log.removed === true || parseAddress(log.address) !== address) return null
      const [signature, ...rest] = log.topics
      if (typeof signature !== 'string') return null
      // viem matches the event by the exact topic string, so the decoder is handed the same lowercased topic.
      const topic = signature.toLowerCase() as Hex
      if (!ESCROW_EVENT_TOPICS.has(topic)) return null
      const decoded = decodeEventLog({ abi: b20GiftVaultAbi, topics: [topic, ...rest], data: log.data, strict: true })
      return isEscrowEvent(decoded) ? decoded : null
    },
  })
}

export type EscrowVault = ReturnType<typeof escrowVault>
