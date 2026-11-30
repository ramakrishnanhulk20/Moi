import type { Address, Hash, Hex, LocalAccount } from 'viem'
import type { GiftState } from './state.ts'

// What a chain hands the version 3 gate, approver, decline and wallet challenge. Nothing here imports a chain
// package: Base and BNB Chain each build these from their own code (S4, S5), and the shared services from
// @moi/base's sign-in, rate limits, store and wallet proof, so the rules in gate.ts and approver.ts hold for both
// chains by construction. Each contract below is the one today's @moi/base function keeps, so Base's real code can
// be passed straight in; where v3 needs more (the epoch, the history check, the vault in the token watch keys),
// the extra is stated.

/** One block, read once, whose number pins every read of a decision and whose time is the chain's clock. */
export type ChainBlock = Readonly<{ number: bigint; timestamp: bigint }>

/** A gift as GiftEscrow.getGift returns it, its state named by state.ts's giftState('v3', n). */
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

/** The vault's approver(), approvalEpoch() and approverStopped(), all read at one block. */
export type ApproverState = Readonly<{ approver: Address; epoch: bigint; stopped: boolean }>

/** What the vault holds of a token and what its open gifts owe in it, raw units, at one block. */
export type Reserve = Readonly<{ balance: bigint; owed: bigint }>

/** A holders-only drop's gate, as @moi/base gateDecision answers it for the chain's own list of gate tokens. */
export type HolderGate = 'no_gate' | 'holder' | 'gate_token_not_listed' | 'not_a_holder' | 'upstream_error'

/**
 * The chain reads. `blockNumber` omitted means the latest block. Every read throws on an RPC failure, a timeout
 * or an answer that does not decode; nothing here swallows an error into a default.
 */
export type ChainReads = Readonly<{
  /** The chain id the RPC itself reports. */
  chainId: () => Promise<number>
  latestBlock: () => Promise<ChainBlock>
  blockNumber: () => Promise<bigint>
  readGift: (vault: Address, giftId: bigint, blockNumber?: bigint) => Promise<EscrowGift>
  approverState: (vault: Address, blockNumber: bigint) => Promise<ApproverState>
  hasClaimed: (vault: Address, giftId: bigint, recipient: Address, blockNumber: bigint) => Promise<boolean>
  /**
   * True when the vault itself would refuse `recipient` beyond the zero address, the vault and the gift's own
   * token, which the approver checks itself: on Base USDC, the Aero router and any live B20; on BNB Chain BSC-USD,
   * the trading contract, Permit2, every stock and every rule contract a listed or owed token names.
   */
  refusesRecipient: (vault: Address, recipient: Address, blockNumber: bigint) => Promise<boolean>
  /** Never throws: a failed read is 'upstream_error'. */
  holderGate: (gift: EscrowGift, recipient: Address, blockNumber: bigint) => Promise<HolderGate>
  /**
   * True only when the token's own rules, read live at `blockNumber`, allow the payout from the vault to
   * `recipient` and allow the gift's original sender (V3-C48). Policy ids are never cached.
   */
  tokenRulesAllow: (
    q: Readonly<{ token: Address; vault: Address; recipient: Address; sender: Address }>,
    blockNumber: bigint,
  ) => Promise<boolean>
  reserve: (token: Address, vault: Address, blockNumber: bigint) => Promise<Reserve>
}>

/** @moi/base checkToken's answer. 'pricing_hold' does not stop a claim, which pays raw units. */
export type TokenCheck = 'ok' | 'under_review' | 'pricing_hold' | 'store_unavailable' | 'upstream_error'

/**
 * The per-vault token watch (V3-C68, Q4): @moi/base checkToken with keys that carry the vault, so a hold set
 * for one vault never stops another. 'under_review' sets the hold; only a recorded human review lifts it.
 */
export type TokenWatch = Readonly<{ checkToken: (token: Address, block: ChainBlock) => Promise<TokenCheck> }>

/**
 * A gift's value at its creation block, in dollars with 8 decimals and integers rounding down (V3-C47, Q5): a
 * purchase is the stablecoin it spent (GiftBought.amountIn); a Base createGift gift is priced by Chainlink; a BNB
 * createGift gift is 'refuse' until a price source exists. The shape of @moi/base cachedGiftValue. A refusal is
 * `permanent` when no later reading of the same gift can answer differently, so the keeper may stop asking.
 */
export type GiftValueReading =
  | Readonly<{ kind: 'priced'; perSlotUsd8: bigint; totalUsd8: bigint }>
  | Readonly<{ kind: 'refuse'; detail: string; permanent: boolean }>
  | Readonly<{ kind: 'store_unavailable'; detail: string }>

export type GiftRef = Readonly<{ chainId: number; vault: Address; giftId: bigint }>

/**
 * Places a chain refuses, by the platform's ISO 3166-1 country code, and inside a country by the region part
 * of ISO 3166-2 (Crimea, UA-43, is "43"). Base supplies its list; BNB Chain supplies the union of V3-C26's list
 * and Binance's own (Q8).
 */
export type RegionRules = Readonly<{
  blockedCountries: ReadonlySet<string>
  blockedRegions: ReadonlyMap<string, ReadonlySet<string>>
}>

/** The chain's region list and the hash of the declaration wording its claimers tick, stored with each approval. */
export type ChainRules = Readonly<{ regions: RegionRules; declarationHash: Hex }>

/** @moi/base stampDecision's answer. It can only deny (V3-C50). */
export type StampDecision = Readonly<{ allowed: true }> | Readonly<{ allowed: false; reason: string }>

export type SlotRef = GiftRef & Readonly<{ identityHash: string }>

/** One person's claim on one gift's slot. `emailHash` is the sign-in's mailbox hash, when it named one. */
export type SlotRequest = SlotRef & Readonly<{ recipient: Address; nonce: string; emailHash?: string }>

export type ApprovalPath = 'relayer' | 'wallet'

/** One recorded approval. `epoch` is the approvalEpoch() it was signed for. */
export type ApprovalEntry = Readonly<{
  deadline: bigint
  path: ApprovalPath
  approvalHash: string
  declarationHash: string
  country: string
  at: bigint
  epoch: bigint
}>

export type SlotRecord = Readonly<{
  nonce: string
  recipient: Address
  status: 'pending' | 'claimed'
  email?: string
  approvals: readonly ApprovalEntry[]
}>

export type ApprovalRecord = SlotRef &
  Readonly<{
    nonce: string
    deadline: bigint
    path: ApprovalPath
    approvalHash: string
    declarationHash: string
    country: string
    at: bigint
    epoch: bigint
    slotsLeft: number
    readBlock: bigint
  }>

export type ReserveResult = 'reserved' | 'held' | 'taken_by_identity' | 'recipient_taken' | 'store_unavailable'
export type RecordResult = 'recorded' | 'not_holder' | 'gift_full' | 'store_unavailable'
export type ReleaseResult = 'released' | 'claimed' | 'pending'
export type LapseNote = 'noted' | 'claimed' | 'pending'
export type LapseRecord = Readonly<{ count: number; lastDeadline: bigint }>
export type DropApprovalResult = 'dropped' | 'kept' | 'store_unavailable'
export type DropResult = 'dropped' | 'kept' | 'store_unavailable'
export type HistoryCheck = 'intact' | 'lost' | 'store_unavailable'

export type LockResult<T> =
  | Readonly<{ ran: true; value: T; lost: boolean }>
  | Readonly<{ ran: false; reason: 'busy' | 'store_unavailable' }>

/**
 * The one-slot-per-person memory (V3-C25, V3-C46), with @moi/base store.ts's contracts and the chain reader
 * already bound for the two calls that read hasClaimed. Every key names the chain, the vault and the gift. Every
 * call answers 'store_unavailable' (or 'pending') on any doubt and never reads a lost reply as success; each
 * throws on a malformed field before any request.
 * The one change from today: an approval counts against its person as a lapse only when it was on the 'wallet'
 * path and was signed for `epochNow`, the vault's epoch now. One signed for an earlier epoch was killed by a stop
 * or an approver change before the person could use it, so it never counts (brief 5.4).
 */
export type SlotStore = Readonly<{
  /**
   * Whether the store can prove its history is intact, so a flushed or restored store cannot reset this memory
   * (V3-C82). 'lost' and 'store_unavailable' both stop every approval. The mechanism is the store's (S12a).
   */
  historyIntact: () => Promise<HistoryCheck>
  /**
   * Takes the gift's slot for one person atomically: 'held' for the same nonce and recipient again,
   * 'taken_by_identity' for this identity under another nonce or recipient or for another identity under the same
   * mailbox, 'recipient_taken' for another identity's recipient, else 'reserved'.
   */
  reserveSlot: (r: SlotRequest) => Promise<ReserveResult>
  /** The identity's record for the gift with every approval, or undefined when there is none. */
  readSlot: (ref: SlotRef) => Promise<SlotRecord | undefined | 'store_unavailable'>
  /**
   * 'claimed' when the vault's hasClaimed is true at the latest block (the slot is kept for good); 'released'
   * when it is false and every approval's deadline is before `chainNow` and that block's time, freeing the slot and
   * keeping each charged lapse; 'pending' otherwise.
   */
  releaseSlot: (ref: SlotRef, chainNow: bigint, epochNow: bigint) => Promise<ReleaseResult>
  /** Records as lapses the charged approvals whose deadline passed with no claim on chain; the slot stays. */
  noteLapses: (ref: SlotRef, chainNow: bigint, epochNow: bigint) => Promise<LapseNote>
  readLapses: (ref: SlotRef) => Promise<LapseRecord | 'store_unavailable'>
  /**
   * Adds an approval while this nonce holds the slot and the gift's live approvals are fewer than `slotsLeft`,
   * read at `readBlock` whose time is `at` ('gift_full' otherwise). The caller hands the approval out only after
   * 'recorded'.
   */
  recordApproval: (a: ApprovalRecord) => Promise<RecordResult>
  /** Deletes one approval that never left the server; 'kept' once a claim was seen against it. */
  dropApproval: (a: SlotRef & Readonly<{ approvalHash: string; deadline: bigint }>) => Promise<DropApprovalResult>
  /** Gives back a reservation that holds no approval; 'kept' when it holds one, another nonce or a claim. */
  dropReservation: (r: SlotRequest) => Promise<DropResult>
  /** Runs `fn` under the named lock; `stillHeld` re-reads it, `release` gives it up early. */
  withLock: <T>(
    name: string,
    ttlMs: number,
    fn: (stillHeld: () => Promise<boolean>, release: () => Promise<boolean>) => Promise<T>,
  ) => Promise<LockResult<T>>
}>

export type SignInResult =
  | Readonly<{ kind: 'ok'; identityHash: Hex; emailHash?: Hex; provider: 'email' | 'google'; wallets: readonly Address[] }>
  | Readonly<{ kind: 'refuse'; reason: 'no_token' | 'invalid_token' | 'linked_account' | 'no_wallet' | 'upstream_error' }>

/**
 * Sign-in verification (V3-C45), @moi/base identity.ts. `tokenLooksValid` is the shape check that needs no
 * request; `checkSignIn` verifies the identity token itself (algorithm, issuer, app, expiry, age), refuses an
 * account with more than one sign-in method as 'linked_account', and names a mailbox only when the sign-in proves it.
 */
export type SignInCheck = Readonly<{
  tokenLooksValid: (token: unknown) => token is string
  checkSignIn: (identityToken: string) => Promise<SignInResult>
}>

export type LimitResult = 'ok' | 'limited' | 'store_unavailable'

/** `giftKey` is `<chainId>:<giftId>` in decimal, the form @moi/base checkLimits takes. */
export type LimitKeys = Readonly<{ clientKey: string; aggregateKey?: string; identityHash?: string; giftKey?: string }>

/**
 * The rate limits (V3-C53), @moi/base checkLimits: counts the client address, then each key given, stops at the
 * first refusal, and answers 'store_unavailable' for a check that throws or times out. `clientCounted` means the
 * address was counted once already in this request and must not be counted again.
 */
export type RateLimits = Readonly<{
  checkLimits: (k: LimitKeys, options?: Readonly<{ clientCounted?: boolean }>) => Promise<LimitResult>
}>

export type ClientAddressKeys = Readonly<{ address: string; aggregate?: string }>

/** @moi/base clientAddressKeys: the platform-set client address as rate-limit keys. Throws for anything not one IP. */
export type ClientAddress = (ip: string, options?: Readonly<{ ipv4Aggregate?: boolean }>) => ClientAddressKeys

export type PlatformCountry = Readonly<{ country: string | null; region: string | null }>

/** @moi/base readPlatformCountry: the hosting platform's own country and region fields only, upper-cased, or null. */
export type ReadPlatformCountry = (headers: Headers) => PlatformCountry

/** @moi/base failureKind: the class names down an error's causes, never a message. */
export type FailureKind = (error: unknown) => string

export const walletProofTypes = {
  WalletProof: [
    { name: 'giftId', type: 'uint256' },
    { name: 'wallet', type: 'address' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'expiresAt', type: 'uint64' },
  ],
} as const

export type WalletProofTypedData = Readonly<{
  domain: Readonly<{ name: 'Moi wallet proof'; version: '1'; chainId: number; verifyingContract: Address }>
  types: typeof walletProofTypes
  primaryType: 'WalletProof'
  message: Readonly<{ giftId: bigint; wallet: Address; nonce: Hex; expiresAt: bigint }>
}>

export type WalletChallengeRequest = GiftRef & Readonly<{ wallet: Address; identityHash: string }>
export type WalletProofRequest = WalletChallengeRequest & Readonly<{ nonce: Hex; expiresAt: bigint; signature: Hex }>
export type WalletProofResult = 'ok' | 'expired' | 'unknown_or_used' | 'wrong_identity' | 'bad_signature' | 'store_unavailable'

/**
 * The outside-wallet proof, @moi/base walletProof.ts with its store and chain reader bound: a one-time challenge
 * for this gift, wallet and identity under the vault's own domain, good for 300 chain seconds, taken once, and
 * checked with the chain's own verifyTypedData so smart wallets work.
 */
export type WalletProof = Readonly<{
  issueWalletChallenge: (c: WalletChallengeRequest, chainNow: bigint) => Promise<WalletProofTypedData | 'store_unavailable'>
  checkWalletProof: (p: WalletProofRequest, chainNow: bigint) => Promise<WalletProofResult>
}>

/** What the relayer needs to send one v3 claim; it builds the vault's own argument order (F2). */
export type ClaimToRelay = Readonly<{ giftId: bigint; recipient: Address; keySignature: Hex; deadline: bigint; approval: Hex }>
export type DeclineToRelay = Readonly<{ giftId: bigint; keySignature: Hex; sender: Address }>

/** @moi/base RelayRefusalCode. */
export type RelayRefusalCode =
  | 'lock_lost'
  | 'relayer_unsettled'
  | 'store_unavailable'
  | 'rpc_unavailable'
  | 'simulation_failed'
  | 'gas_price_ceiling'
  | 'daily_cap'
  | 'reverted'
  | 'no_event'
  | 'timeout'

export type RelayRefused = Readonly<{ kind: 'refused'; code: RelayRefusalCode; detail?: string }>
type Sent = Readonly<{ kind: 'sent'; hash: Hash; blockNumber: bigint }>
export type ClaimRelayResult = (Sent & Readonly<{ claimed: Readonly<{ amount: bigint }> }>) | RelayRefused
export type DeclineRelayResult = Sent | RelayRefused

/** Opaque to the gate: it is handed back to the relayer unchanged. */
export type RelayerLock = Readonly<{ stillHeld: () => Promise<boolean>; release: () => Promise<boolean> }>

/**
 * The relayer for this vault (S9, S10), shaped like @moi/base relayer.ts: one lock per relayer wallet, waited on
 * for at most `waitMs`; a send only after a simulation at the latest block, under the nonce rule, the gas ceiling
 * and the daily caps; success only from the vault's own event in a mined receipt (V3-C27, V3-C52).
 * `refusedBeforeSend` is true only for a code answered before anything reached the node.
 */
export type ClaimRelayer = Readonly<{
  withRelayerLock: <T>(fn: (lock: RelayerLock) => Promise<T>, options?: Readonly<{ waitMs?: number }>) => Promise<LockResult<T>>
  relayClaim: (lock: RelayerLock, claim: ClaimToRelay) => Promise<ClaimRelayResult>
  relayDecline: (lock: RelayerLock, decline: DeclineToRelay) => Promise<DeclineRelayResult>
  refusedBeforeSend: (code: unknown) => boolean
}>

export type ApproverAccount = Pick<LocalAccount, 'address' | 'signTypedData'>

/**
 * Everything one chain supplies for one of its version 3 vaults. `chainId` and `vault` name the vault this
 * adapter serves; the registry decides whether it is one of Moi's.
 */
export type ChainAdapter = Readonly<{
  chainId: number
  vault: Address
  reads: ChainReads
  rules: ChainRules
  /** This vault's own approver key (V3-C81). */
  approverAccount: ApproverAccount
  tokenWatch: TokenWatch
  valueAtCreation: (gift: EscrowGift, ref: GiftRef) => Promise<GiftValueReading>
  slots: SlotStore
  walletProof: WalletProof
  relayer: ClaimRelayer
  /** A recipient's country stamp, where the chain has one (Base's Coinbase stamp; BNB Chain has none). */
  countryStamp?: (recipient: Address) => Promise<StampDecision>
}>

/** The services every chain shares. */
export type SharedServices = Readonly<{
  signIn: SignInCheck
  limits: RateLimits
  clientAddress: ClientAddress
  platformCountry: ReadPlatformCountry
  failureKind: FailureKind
  /** The key behind every identity hash, reservation nonce and lock name. */
  identityHashKey: `0x${string}`
}>
