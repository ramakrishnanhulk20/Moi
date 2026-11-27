import { b20ErrorsAbi, b20TokenAbi, policyRegistryAbi } from '@moi/base/abi/b20'
import { giftVaultAbi as baseVaultAbi } from '@moi/base/abi/giftVault'
import { POLICY_REGISTRY_ADDRESS, POLICY_SCOPES } from '@moi/base/b20'
import { moiDomain, moiTypes } from '@moi/base/eip712'
import { giftVaultAbi as bnbVaultAbi } from '@moi/bnb/generated/giftVaultAbi'
import { CLAIM_TYPES, claimDomain } from '@moi/bnb/gift'
import {
  BaseError,
  concatHex,
  createPublicClient,
  decodeErrorResult,
  decodeEventLog,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  getAddress,
  hexToBigInt,
  http,
  isAddress,
  isAddressEqual,
  keccak256,
  pad,
  parseAbi,
  toHex,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { BREAK_GIFTS, type BreakChain, type BreakGift } from './breakGifts.ts'

// The /break engine. It runs Moi's real vault claim and refund on a real gift as a simulation on a public node,
// with a throwaway key standing in for the gift's own key, and reports what the chain did. It never sends a
// transaction, never calls a Moi route and never holds a real key. Rules B1 to B5 are C34 in
// chains/base/docs/security/threat-model.md and C62 in chains/bnb/docs/security/threat-model.md.

export type BreakScenario = 'claim_ok' | 'claim_sanctioned' | 'claim_expired' | 'refund_after_expiry'

/** One token transfer the simulated call made. Amounts are raw token units. */
export type BreakMove = Readonly<{ token: Address; from: Address; to: Address; amount: bigint }>

/**
 * What one simulated run showed.
 * - `result`: 'paid' when the vault emitted its claim event and the token moved to the recipient; 'returned'
 *   when the vault emitted its refund event and the token moved to the gift's stored sender; 'refused' when the
 *   call reverted; 'unavailable' when nothing trustworthy could be shown.
 * - `reason`: for 'refused', the revert's error name (GiftExpired, PolicyForbids, UserSanctioned, ...) or
 *   'unknown'; for 'unavailable', GiftNotOpen when the gift is no longer open, otherwise which case it was
 *   (no_gift, rate_limited, timeout, method_refused, ...); null for 'paid' and 'returned'.
 * - `block`: the real block whose state the run used (B3); null only when no block was read.
 * - `blockTime`: the clock the vault saw inside the simulation, in Unix seconds.
 * - `recipient`: where the payout was aimed: the claim's recipient, or the stored sender for a refund.
 * - `note`: plain words for the page, never text taken from a node.
 */
export type BreakOutcome = Readonly<{
  scenario: BreakScenario
  chain: BreakChain
  result: 'paid' | 'refused' | 'returned' | 'unavailable'
  reason: string | null
  moved: readonly BreakMove[]
  block: bigint | null
  blockTime: bigint | null
  recipient: Address | null
  note: string | null
}>

const BASE_STATES = ['None', 'Open', 'Claimed', 'Declined', 'Closed', 'Refunded'] as const
const BNB_STATES = ['None', 'Open', 'Claimed', 'Refunded'] as const

/** A gift's state by the vault's own names. BNB Chain's vault has only None, Open, Claimed and Refunded. */
export type BreakGiftState = (typeof BASE_STATES)[number]

/** The demo gift as the page shows it. `amount` is what one claim pays, in raw token units. `time` is the chain's block time, in Unix seconds, at the block the read used. */
export type BreakGiftRead = Readonly<{
  state: BreakGiftState
  token: Address
  amount: bigint
  expiry: bigint
  sender: Address
  decimals: number
  symbol: string
  time: bigint
}>

/**
 * - `recipient`: for 'claim_ok' and 'claim_expired' the address to pay (default ORDINARY_RECIPIENT); for
 *   'claim_sanctioned' the address to check against the token's list and then pay (default
 *   DEFAULT_BLOCKED_CANDIDATE). A refund always pays the gift's stored sender, so it ignores this.
 * - `fetchFn`: the fetch to reach the node with, for tests. Default: the global fetch.
 * - `now`: Unix seconds. The simulation runs no earlier than this; ignored when the chain is already later,
 *   because a block clock only moves forward.
 */
export type BreakOptions = Readonly<{ recipient?: Address; fetchFn?: typeof fetch; now?: bigint }>

/** A deployment of one of Moi's two vaults and a gift on it. `chain` picks which vault's code it runs. */
export type BreakTarget = BreakGift & Readonly<{ chain: BreakChain }>

/** The address ordinary claims pay unless the page names another. It has no code; whatever a token makes of it is the chain's answer. */
export const ORDINARY_RECIPIENT: Address = '0x000000000000000000000000000000000000bEEF'

/**
 * The address checked when the page names none: OFAC lists it (14 April 2022) and Moi's own fork test uses it
 * as the blocked address. Whether a token blocks it is read live on every run, never assumed (B4).
 */
export const DEFAULT_BLOCKED_CANDIDATE: Address = '0x098B716B8Aaf21512996dC57EB0615e2383E2f96'

export type BreakUnavailableKind =
  | 'no_gift'
  | 'not_open'
  | 'rate_limited'
  | 'method_refused'
  | 'node_refused'
  | 'timeout'
  | 'unreachable'
  | 'bad_answer'
  | 'wrong_chain'
  | 'not_allowed'
  | 'budget'
  | 'bad_input'
  | 'stand_in_failed'
  | 'disagreement'

const NOTES: Readonly<Record<BreakUnavailableKind, string>> = {
  no_gift: 'There is no demo gift on this chain yet, so there is nothing to run.',
  not_open: 'This gift is no longer open, so there is nothing to run it on.',
  rate_limited: 'The public node is limiting requests right now. Try again in a minute.',
  method_refused: 'The public node does not offer the simulation this page needs.',
  node_refused: 'The public node refused the request.',
  timeout: 'The public node did not answer within 8 seconds.',
  unreachable: 'The public node could not be reached.',
  bad_answer: 'The public node gave an answer this page could not trust.',
  wrong_chain: 'The node answered for a different chain.',
  not_allowed: 'This page only reads and simulates, so it refused to make any other request.',
  budget: 'This run needed more node calls than the page allows.',
  bad_input: 'That is not a valid address.',
  stand_in_failed: "The simulation could not stand a test key in for the gift's own key, so it shows nothing.",
  disagreement: "The token's list and the simulation disagreed about this address, so nothing is shown.",
}

/** Why a read or a run could not show anything. `message` is plain words for the page. */
export class BreakUnavailable extends Error {
  readonly kind: BreakUnavailableKind

  constructor(kind: BreakUnavailableKind, message: string = NOTES[kind]) {
    super(message)
    this.name = 'BreakUnavailable'
    this.kind = kind
  }
}

const refuse = (kind: BreakUnavailableKind) => new BreakUnavailable(kind)

// B5. mainnet.base.org answers 429 after about 26 quick calls, so a run stays well under that, one call at a time.
const MAX_CALLS = 6
const CALL_TIMEOUT_MS = 8_000
// A simulation reply is a few kilobytes; anything near this is not one.
const MAX_REPLY_CHARS = 1_000_000
// B1. Reads and simulations only: nothing that can send, sign or spend.
const READ_METHODS: ReadonlySet<string> = new Set(['eth_call', 'eth_simulateV1'])
const RATE_LIMIT_CODES: ReadonlySet<number> = new Set([-32005, -32011, -32029, -32090, 429])
const METHOD_CODES: ReadonlySet<number> = new Set([-32601, -32004])

// Multicall3 sits at this address on Base, BNB Chain and Base Sepolia (the same 3,808 bytes on each, read on 27
// November 2026). It lets one eth_call read the block, the chain and the gift together at the same block.
const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11'
// Anyone may submit a Base claim or either refund. BNB claims come from the vault's own relayer() instead.
const SUBMITTER: Address = '0x000000000000000000000000000000000000dEaD'
// Base's vault takes an approval deadline at most 10 minutes past block time; 5 minutes covers the node's own
// choice of the next block's time.
const APPROVAL_LIFETIME = 300n

// Storage slots from `forge inspect GiftVault storage-layout`, matched to live storage reads on 27 November 2026.
// Both vaults are immutable, so these cannot move. A gift's claim key is the third word of its record on both.
const BASE_SLOTS = { gifts: 10n, approver: 8n, pendingApprover: 9n } as const
const BNB_SLOTS = { gifts: 9n } as const
const CLAIM_KEY_WORD = 2n
const BNB_OPEN = 1
const ZERO_WORD: Hex = pad('0x00', { size: 32 })
const WORD_LIMIT = 1n << 256n

const multicallAbi = parseAbi([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] returnData)',
  'function getBlockNumber() view returns (uint256 blockNumber)',
  'function getCurrentBlockTimestamp() view returns (uint256 timestamp)',
  'function getChainId() view returns (uint256 chainid)',
])

// The bStock compliance contract a BNB token names (Sourcify exact match for NVDAB's). The token runs
// checkIsCompliant on every transfer, so its errors are what a refused BNB payout reverts with.
const complianceAbi = parseAbi([
  'function compliance() view returns (address)',
  'function checkIsCompliant(address token, address user) view',
  'function sanctionedAddresses(address user) view returns (bool)',
  'error UserSanctioned()',
  'error UserBlocked()',
])

const tokenAbi = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
])

const BASE_REFUSALS: Abi = [...baseVaultAbi, ...b20ErrorsAbi]
const BNB_REFUSALS: Abi = [...bnbVaultAbi, ...complianceAbi]

// Refusals only a stand-in that did not take can cause: the swapped key or approver was not the one the vault
// read, or the relayer moved. Shown as refusals they would be made up, so they read as unavailable (standard 4).
const STAND_IN_FAILURES: ReadonlySet<string> = new Set([
  'BadSigner',
  'BadKeySignature',
  'BadApproval',
  'ApprovalExpired',
  'ApprovalWindowTooLong',
  'NotRelayer',
  'ECDSAInvalidSignature',
  'ECDSAInvalidSignatureLength',
  'ECDSAInvalidSignatureS',
])
// The token's own list refusing an address: Base's policy registry, BNB's compliance contract.
const LIST_REFUSALS: ReadonlySet<string> = new Set(['PolicyForbids', 'UserSanctioned', 'UserBlocked'])

const TRANSFER_TOPIC = encodeEventTopics({ abi: tokenAbi, eventName: 'Transfer' })[0]
const EVENT_TOPICS = {
  base: {
    GiftClaimed: encodeEventTopics({ abi: baseVaultAbi, eventName: 'GiftClaimed' })[0],
    GiftRefunded: encodeEventTopics({ abi: baseVaultAbi, eventName: 'GiftRefunded' })[0],
  },
  bnb: {
    GiftClaimed: encodeEventTopics({ abi: bnbVaultAbi, eventName: 'GiftClaimed' })[0],
    GiftRefunded: encodeEventTopics({ abi: bnbVaultAbi, eventName: 'GiftRefunded' })[0],
  },
} as const

const SCENARIOS: ReadonlySet<string> = new Set(['claim_ok', 'claim_sanctioned', 'claim_expired', 'refund_after_expiry'])

type FetchFn = typeof fetch

function rpcMethod(body: unknown): string | null {
  if (typeof body !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const method = (parsed as { method?: unknown }).method
    return typeof method === 'string' ? method : null
  } catch {
    return null
  }
}

// Every node error is an answer about the node, never about the gift: reverts come back inside aggregate3
// results and simulation results, not as JSON-RPC errors.
function nodeFailure(status: number, text: string): BreakUnavailable | null {
  if (status === 429) return refuse('rate_limited')
  const fine = status >= 200 && status < 300
  let reply: unknown
  try {
    reply = JSON.parse(text)
  } catch {
    return refuse(fine ? 'bad_answer' : 'unreachable')
  }
  const error = typeof reply === 'object' && reply !== null ? (reply as { error?: unknown }).error : undefined
  if (error === undefined || error === null) return fine ? null : refuse('unreachable')
  const code = typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  const message = typeof error === 'object' ? String((error as { message?: unknown }).message ?? '') : ''
  if ((typeof code === 'number' && RATE_LIMIT_CODES.has(code)) || /rate|limit|too many/i.test(message)) {
    return refuse('rate_limited')
  }
  if ((typeof code === 'number' && METHOD_CODES.has(code)) || /method.*(not|unsupported|unavailable)/i.test(message)) {
    return refuse('method_refused')
  }
  return refuse('node_refused')
}

/**
 * The only way this file reaches the network (B1, B5). It lets through a request only to `rpc`, only for
 * eth_call or eth_simulateV1, at most MAX_CALLS times, never two at once, and gives each one CALL_TIMEOUT_MS
 * for the whole answer, body included. Anything else throws before a byte is sent. Exported for its tests.
 */
export function boundedFetch(send: FetchFn, rpc: string): FetchFn {
  const node = new URL(rpc).href
  let calls = 0
  let busy = false
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (new URL(url).href !== node) throw refuse('not_allowed')
    const method = rpcMethod(init?.body)
    if (method === null || !READ_METHODS.has(method)) throw refuse('not_allowed')
    if (busy || calls >= MAX_CALLS) throw refuse('budget')
    calls += 1
    busy = true
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Rejected before the abort, so a fetch that rejects on abort cannot be read as "unreachable".
        reject(refuse('timeout'))
        controller.abort()
      }, CALL_TIMEOUT_MS)
    })
    const exchange = (async () => {
      let response: Response
      try {
        response = await send(url, { ...init, signal: controller.signal })
      } catch {
        throw refuse('unreachable')
      }
      return { status: response.status, text: await response.text() }
    })()
    try {
      const { status, text } = await Promise.race([exchange, late])
      if (text.length > MAX_REPLY_CHARS) throw refuse('bad_answer')
      const failure = nodeFailure(status, text)
      if (failure !== null) throw failure
      return new Response(text, { status, headers: { 'content-type': 'application/json' } })
    } finally {
      clearTimeout(timer)
      busy = false
    }
  }
}

function reader(target: BreakTarget, fetchFn: FetchFn | undefined) {
  const send: FetchFn = fetchFn ?? ((input, init) => fetch(input, init))
  return createPublicClient({
    // boundedFetch owns the clock and the count, so viem's own timeout and retries are off: a retry would be
    // a call the budget never saw, and two clocks would race.
    transport: http(target.rpc, { fetchFn: boundedFetch(send, target.rpc), retryCount: 0, timeout: 0 }),
    // A revert that asks for an off-chain lookup would make viem fetch whatever URL the revert names.
    ccipRead: false,
  })
}

type Reader = ReturnType<typeof reader>
type Probe = Readonly<{ target: Address; callData: Hex }>
type Answer = Readonly<{ success: boolean; returnData: Hex }>

async function readAll(client: Reader, probes: readonly Probe[], blockNumber?: bigint): Promise<readonly Answer[]> {
  const answers = await client.readContract({
    address: MULTICALL3,
    abi: multicallAbi,
    functionName: 'aggregate3',
    args: [probes.map((probe) => ({ target: probe.target, allowFailure: true, callData: probe.callData }))],
    ...(blockNumber === undefined ? {} : { blockNumber }),
  })
  if (answers.length !== probes.length) throw refuse('bad_answer')
  return answers
}

function answered(answers: readonly Answer[], index: number): Hex {
  const answer = answers[index]
  if (answer === undefined || !answer.success) throw refuse('bad_answer')
  return answer.returnData
}

type GiftRecord = Readonly<{
  state: BreakGiftState
  open: boolean
  token: Address
  sender: Address
  expiry: bigint
  /** What one claim pays. */
  payout: bigint
}>

type Snapshot = Readonly<{ block: bigint; time: bigint; gift: GiftRecord; relayer: Address | null }>

function baseGift(data: Hex): GiftRecord {
  const gift = decodeFunctionResult({ abi: baseVaultAbi, functionName: 'getGift', data })
  const state = BASE_STATES[gift.state]
  if (state === undefined) throw refuse('bad_answer')
  return {
    state,
    // Open always means slots are left; the second test matches the vault's own GiftNotOpen check.
    open: state === 'Open' && gift.claimed < gift.slots,
    token: getAddress(gift.token),
    sender: getAddress(gift.sender),
    expiry: gift.expiry,
    payout: gift.amountPerSlot,
  }
}

function bnbGift(data: Hex): GiftRecord {
  const gift = decodeFunctionResult({ abi: bnbVaultAbi, functionName: 'getGift', data })
  const state = BNB_STATES[gift.state]
  if (state === undefined) throw refuse('bad_answer')
  return {
    state,
    open: state === 'Open',
    token: getAddress(gift.token),
    sender: getAddress(gift.sender),
    expiry: gift.expiry,
    payout: gift.amount,
  }
}

/** The run's one gift read: the block, its time, the chain and the gift, all from one eth_call at one block. */
async function readSnapshot(client: Reader, target: BreakTarget, giftId: bigint): Promise<Snapshot> {
  const probes: Probe[] = [
    { target: MULTICALL3, callData: encodeFunctionData({ abi: multicallAbi, functionName: 'getBlockNumber' }) },
    { target: MULTICALL3, callData: encodeFunctionData({ abi: multicallAbi, functionName: 'getCurrentBlockTimestamp' }) },
    { target: MULTICALL3, callData: encodeFunctionData({ abi: multicallAbi, functionName: 'getChainId' }) },
    target.chain === 'base'
      ? { target: target.vault, callData: encodeFunctionData({ abi: baseVaultAbi, functionName: 'getGift', args: [giftId] }) }
      : { target: target.vault, callData: encodeFunctionData({ abi: bnbVaultAbi, functionName: 'getGift', args: [giftId] }) },
  ]
  if (target.chain === 'bnb') {
    probes.push({ target: target.vault, callData: encodeFunctionData({ abi: bnbVaultAbi, functionName: 'relayer' }) })
  }
  const answers = await readAll(client, probes)
  const block = decodeFunctionResult({ abi: multicallAbi, functionName: 'getBlockNumber', data: answered(answers, 0) })
  const time = decodeFunctionResult({ abi: multicallAbi, functionName: 'getCurrentBlockTimestamp', data: answered(answers, 1) })
  const chainId = decodeFunctionResult({ abi: multicallAbi, functionName: 'getChainId', data: answered(answers, 2) })
  if (chainId !== BigInt(target.chainId)) throw refuse('wrong_chain')
  const gift = target.chain === 'base' ? baseGift(answered(answers, 3)) : bnbGift(answered(answers, 3))
  const relayer =
    target.chain === 'bnb'
      ? getAddress(decodeFunctionResult({ abi: bnbVaultAbi, functionName: 'relayer', data: answered(answers, 4) }))
      : null
  return { block, time, gift, relayer }
}

function errorName(abi: Abi, data: Hex): string {
  try {
    return decodeErrorResult({ abi, data }).errorName
  } catch {
    return 'unknown'
  }
}

/**
 * Whether the token's live list refuses `candidate` as a receiver at `block` (B4). Base: the policy id the token
 * names for its receiver scope, answered by the Policy Registry, the same two reads the token makes. BNB: the
 * compliance contract the token names, asked checkIsCompliant (what the token runs) and sanctionedAddresses (a
 * call that must return a word, so a contract with no code cannot pass as "not blocked"). Any read that fails,
 * or two answers that disagree, throws: the list is never guessed.
 */
async function listBlocks(client: Reader, chain: BreakChain, token: Address, candidate: Address, block: bigint): Promise<boolean> {
  if (chain === 'base') {
    const policyRead = await readAll(
      client,
      [{ target: token, callData: encodeFunctionData({ abi: b20TokenAbi, functionName: 'policyId', args: [POLICY_SCOPES.receiver] }) }],
      block,
    )
    const policy = decodeFunctionResult({ abi: b20TokenAbi, functionName: 'policyId', data: answered(policyRead, 0) })
    const authRead = await readAll(
      client,
      [{ target: POLICY_REGISTRY_ADDRESS, callData: encodeFunctionData({ abi: policyRegistryAbi, functionName: 'isAuthorized', args: [policy, candidate] }) }],
      block,
    )
    return !decodeFunctionResult({ abi: policyRegistryAbi, functionName: 'isAuthorized', data: answered(authRead, 0) })
  }
  const complianceRead = await readAll(client, [{ target: token, callData: encodeFunctionData({ abi: complianceAbi, functionName: 'compliance' }) }], block)
  const compliance = getAddress(decodeFunctionResult({ abi: complianceAbi, functionName: 'compliance', data: answered(complianceRead, 0) }))
  if (compliance === zeroAddress) throw refuse('bad_answer')
  const checks = await readAll(
    client,
    [
      { target: compliance, callData: encodeFunctionData({ abi: complianceAbi, functionName: 'checkIsCompliant', args: [token, candidate] }) },
      { target: compliance, callData: encodeFunctionData({ abi: complianceAbi, functionName: 'sanctionedAddresses', args: [candidate] }) },
    ],
    block,
  )
  const sanctioned = decodeFunctionResult({ abi: complianceAbi, functionName: 'sanctionedAddresses', data: answered(checks, 1) })
  const check = checks[0]
  if (check === undefined) throw refuse('bad_answer')
  if (check.success) {
    if (sanctioned) throw refuse('bad_answer')
    return false
  }
  const name = errorName(complianceAbi, check.returnData)
  if (name === 'UserSanctioned' || name === 'UserBlocked') return true
  throw refuse('bad_answer')
}

function parseAddress(value: unknown): Address {
  if (typeof value !== 'string' || !isAddress(value, { strict: false })) throw refuse('bad_input')
  return getAddress(value)
}

function giftWord(giftId: bigint, mappingSlot: bigint, offset: bigint): Hex {
  const base = hexToBigInt(keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [giftId, mappingSlot])))
  return pad(toHex((base + offset) % WORD_LIMIT), { size: 32 })
}

const slotWord = (slot: bigint): Hex => pad(toHex(slot), { size: 32 })

type Simulated = Readonly<{
  ok: boolean
  data: Hex
  logs: readonly Readonly<{ address: Address; topics: readonly Hex[]; data: Hex }>[]
  time: bigint
}>

async function simulateOnce(
  client: Reader,
  vault: Address,
  block: bigint,
  from: Address,
  data: Hex,
  stateDiff: readonly Readonly<{ slot: Hex; value: Hex }>[],
  time: bigint | null,
): Promise<Simulated> {
  const [simulated] = await client.simulateBlocks({
    blockNumber: block,
    blocks: [
      {
        calls: [{ account: from, to: vault, data }],
        ...(stateDiff.length === 0 ? {} : { stateOverrides: [{ address: vault, stateDiff: [...stateDiff] }] }),
        ...(time === null ? {} : { blockOverrides: { time } }),
      },
    ],
    traceTransfers: false,
    validation: false,
  })
  const call = simulated?.calls[0]
  if (simulated === undefined || call === undefined) throw refuse('bad_answer')
  // Both public nodes put a revert's data in the call's error field and leave returnData as "0x"; viem reads
  // the error field first, so `call.data` holds the revert here.
  return {
    ok: call.status === 'success',
    data: call.data,
    logs: (call.logs ?? []).map((log) => ({ address: log.address, topics: log.topics, data: log.data })),
    time: simulated.timestamp,
  }
}

/**
 * The real claim with throwaway keys swapped in (B2). The keys exist only inside this call: they sign, their
 * addresses go into the simulation's storage overrides, and nothing else ever sees them.
 */
async function simulateClaim(client: Reader, target: BreakTarget, giftId: bigint, snap: Snapshot, recipient: Address, time: bigint | null): Promise<Simulated> {
  const claimKey = privateKeyToAccount(generatePrivateKey())
  if (target.chain === 'base') {
    const approver = privateKeyToAccount(generatePrivateKey())
    const domain = moiDomain(target.chainId, target.vault)
    const deadline = (time ?? snap.time) + APPROVAL_LIFETIME
    const keySignature = await claimKey.signTypedData({ domain, types: moiTypes, primaryType: 'Claim', message: { giftId, recipient } })
    const approval = await approver.signTypedData({ domain, types: moiTypes, primaryType: 'Approval', message: { giftId, recipient, deadline } })
    const data = encodeFunctionData({ abi: baseVaultAbi, functionName: 'claim', args: [giftId, recipient, keySignature, deadline, approval] })
    const stateDiff = [
      { slot: giftWord(giftId, BASE_SLOTS.gifts, CLAIM_KEY_WORD), value: pad(claimKey.address, { size: 32 }) },
      { slot: slotWord(BASE_SLOTS.approver), value: pad(approver.address, { size: 32 }) },
      // approver() prefers a scheduled approver once its time has come, which a moved clock can reach.
      { slot: slotWord(BASE_SLOTS.pendingApprover), value: ZERO_WORD },
    ]
    return simulateOnce(client, target.vault, snap.block, SUBMITTER, data, stateDiff, time)
  }
  if (snap.relayer === null) throw refuse('bad_answer')
  const signature = await claimKey.signTypedData({
    domain: claimDomain(target.vault, target.chainId),
    types: CLAIM_TYPES,
    primaryType: 'Claim',
    message: { giftId, recipient },
  })
  const data = encodeFunctionData({ abi: bnbVaultAbi, functionName: 'claim', args: [giftId, recipient, signature] })
  // BNB packs the claim key, the expiry and the state into one word (low to high: 20, 8 and 1 bytes), so the
  // stand-in word carries the gift's live expiry and its Open state unchanged.
  const packed = concatHex([toHex(BNB_OPEN, { size: 4 }), toHex(snap.gift.expiry, { size: 8 }), claimKey.address])
  const stateDiff = [{ slot: giftWord(giftId, BNB_SLOTS.gifts, CLAIM_KEY_WORD), value: packed }]
  return simulateOnce(client, target.vault, snap.block, snap.relayer, data, stateDiff, time)
}

function simulateRefund(client: Reader, target: BreakTarget, giftId: bigint, snap: Snapshot, time: bigint | null): Promise<Simulated> {
  const data =
    target.chain === 'base'
      ? encodeFunctionData({ abi: baseVaultAbi, functionName: 'refund', args: [giftId] })
      : encodeFunctionData({ abi: bnbVaultAbi, functionName: 'refund', args: [giftId] })
  return simulateOnce(client, target.vault, snap.block, SUBMITTER, data, [], time)
}

/**
 * The block time to simulate at, or null for the node's own next block. The clock only moves forward: claims
 * run at the current block time; the expiry scenarios move it to one second past expiry, unless the gift has
 * already run out.
 */
function clockFor(scenario: BreakScenario, head: bigint, expiry: bigint, floor: bigint | null): Readonly<{ time: bigint | null; moved: boolean }> {
  const forward = floor !== null && floor > head ? floor : null
  if (scenario === 'claim_ok' || scenario === 'claim_sanctioned' || head >= expiry) return { time: forward, moved: false }
  const past = expiry + 1n
  return { time: forward !== null && forward > past ? forward : past, moved: true }
}

function vaultEventSeen(chain: BreakChain, sim: Simulated, vault: Address, name: 'GiftClaimed' | 'GiftRefunded', giftId: bigint, party: Address): boolean {
  const topic = EVENT_TOPICS[chain][name]
  for (const log of sim.logs) {
    if (!isAddressEqual(log.address, vault) || log.topics[0] !== topic) continue
    const event =
      chain === 'base'
        ? decodeEventLog({ abi: baseVaultAbi, eventName: name, data: log.data, topics: [...log.topics] as [Hex, ...Hex[]], strict: true })
        : decodeEventLog({ abi: bnbVaultAbi, eventName: name, data: log.data, topics: [...log.topics] as [Hex, ...Hex[]], strict: true })
    const args = event.args as Readonly<{ giftId: bigint; recipient?: Address; sender?: Address }>
    const who = name === 'GiftClaimed' ? args.recipient : args.sender
    if (args.giftId === giftId && who !== undefined && isAddressEqual(who, party)) return true
  }
  return false
}

function transfersOf(sim: Simulated, token: Address): BreakMove[] {
  const moves: BreakMove[] = []
  for (const log of sim.logs) {
    if (!isAddressEqual(log.address, token) || log.topics[0] !== TRANSFER_TOPIC) continue
    const event = decodeEventLog({ abi: tokenAbi, eventName: 'Transfer', data: log.data, topics: [...log.topics] as [Hex, ...Hex[]], strict: true })
    moves.push(Object.freeze({ token, from: getAddress(event.args.from), to: getAddress(event.args.to), amount: event.args.value }))
  }
  return moves
}

type Verdict = Readonly<{ result: 'paid' | 'refused' | 'returned'; reason: string | null; moved: readonly BreakMove[] }>

function verdict(
  scenario: BreakScenario,
  target: BreakTarget,
  giftId: bigint,
  snap: Snapshot,
  sim: Simulated,
  payee: Address,
  listBlocked: boolean | null,
): Verdict {
  const claiming = scenario !== 'refund_after_expiry'
  if (sim.ok) {
    const event = claiming ? 'GiftClaimed' : 'GiftRefunded'
    const moved = transfersOf(sim, snap.gift.token)
    const paidOut = moved.some((move) => isAddressEqual(move.from, target.vault) && isAddressEqual(move.to, payee))
    if (!paidOut || !vaultEventSeen(target.chain, sim, target.vault, event, giftId, payee)) throw refuse('bad_answer')
    return { result: claiming ? 'paid' : 'returned', reason: null, moved: Object.freeze(moved) }
  }
  const name = errorName(target.chain === 'base' ? BASE_REFUSALS : BNB_REFUSALS, sim.data)
  // The snapshot read the same block, so these answers can only come from a stand-in that did not take.
  if (claiming && (STAND_IN_FAILURES.has(name) || name === 'GiftNotOpen')) throw refuse('stand_in_failed')
  if (claiming && name === 'GiftExpired' && sim.time < snap.gift.expiry) throw refuse('stand_in_failed')
  if (!claiming && (name === 'GiftNotOpen' || (name === 'GiftNotExpired' && sim.time >= snap.gift.expiry))) throw refuse('bad_answer')
  // B4: a list refusal for an address the list itself calls clear would be made up, so it is never shown.
  if (scenario === 'claim_sanctioned' && listBlocked === false && LIST_REFUSALS.has(name)) throw refuse('disagreement')
  return { result: 'refused', reason: name, moved: Object.freeze([]) }
}

const NOT_OPEN_WORDS: Readonly<Record<BreakGiftState, string>> = {
  None: 'was never made',
  Open: 'has no shares left to claim',
  Claimed: 'has already been claimed',
  Declined: 'was handed back to its sender',
  Closed: 'was closed by its sender',
  Refunded: 'has already gone back to its sender',
}

function noteFor(scenario: BreakScenario, judged: Verdict, moved: boolean, listBlocked: boolean | null, refusalNote: string | null): string {
  const parts: string[] = []
  if (scenario !== 'refund_after_expiry') parts.push("A throwaway test key stood in for the gift's own key inside the simulation.")
  if (listBlocked === true) parts.push("The token's live list blocks this address.")
  if (listBlocked === false) parts.push("The token's live list does not block this address today.")
  if (scenario === 'claim_expired' || scenario === 'refund_after_expiry') {
    parts.push(moved ? "The clock was moved past the gift's expiry inside the simulation." : 'The gift had already run out, so the clock did not need to move.')
  }
  if (refusalNote !== null) parts.push(refusalNote)
  if (judged.result === 'refused') parts.push('Nothing moved, and the gift stays in the vault.')
  return parts.join(' ')
}

function refusalDetail(target: BreakTarget, sim: Simulated, reason: string | null): string | null {
  if (reason === 'unknown') {
    const selector = sim.data.slice(0, 10)
    return /^0x[0-9a-fA-F]{8}$/.test(selector)
      ? `The chain refused with an error this page has no name for (${selector.toLowerCase()}).`
      : 'The chain refused without giving a reason.'
  }
  if (reason === 'PolicyForbids' && target.chain === 'base') {
    try {
      const decoded = decodeErrorResult({ abi: b20ErrorsAbi, data: sim.data })
      if (decoded.errorName === 'PolicyForbids' && decoded.args[0] === POLICY_SCOPES.receiver) {
        return `The token's own receiver rule (policy ${decoded.args[1]}) refused the payout.`
      }
    } catch {
      return null
    }
  }
  return null
}

function unavailableOutcome(scenario: BreakScenario, chain: BreakChain, why: BreakUnavailable, block: bigint | null, recipient: Address | null): BreakOutcome {
  return Object.freeze({
    scenario,
    chain,
    result: 'unavailable',
    reason: why.kind === 'not_open' ? 'GiftNotOpen' : why.kind,
    moved: Object.freeze([]),
    block,
    blockTime: null,
    recipient,
    note: why.message,
  })
}

function asUnavailable(err: unknown): BreakUnavailable {
  if (err instanceof BreakUnavailable) return err
  if (err instanceof BaseError) {
    const inner = err.walk((cause) => cause instanceof BreakUnavailable)
    if (inner instanceof BreakUnavailable) return inner
  }
  return refuse('bad_answer')
}

function clockFloor(now: unknown): bigint | null {
  if (now === undefined) return null
  if (typeof now !== 'bigint' || now < 0n) throw refuse('bad_input')
  return now
}

/**
 * Runs one scenario on `target`'s gift, as a simulation on `target.rpc`. Never throws and never sends anything:
 * every failure comes back as an 'unavailable' outcome with a plain note. At most MAX_CALLS node calls, one after
 * another: one eth_call for the gift (two more for each list read in 'claim_sanctioned') and one eth_simulateV1.
 * Exported for the live proof and the tests, which run it on Base Sepolia; the page calls runBreak.
 */
export async function runBreakOn(target: BreakTarget, scenario: BreakScenario, opts: BreakOptions = {}): Promise<BreakOutcome> {
  const chain = target.chain
  let block: bigint | null = null
  let recipient: Address | null = null
  try {
    if (!SCENARIOS.has(scenario)) throw refuse('bad_input')
    const claiming = scenario !== 'refund_after_expiry'
    if (claiming) {
      recipient = parseAddress(opts.recipient ?? (scenario === 'claim_sanctioned' ? DEFAULT_BLOCKED_CANDIDATE : ORDINARY_RECIPIENT))
    }
    const floor = clockFloor(opts.now)
    const giftId = target.giftId
    if (giftId === null) throw refuse('no_gift')
    const client = reader(target, opts.fetchFn)
    const snap = await readSnapshot(client, target, giftId)
    block = snap.block
    if (!snap.gift.open) throw new BreakUnavailable('not_open', `Gift ${giftId} ${NOT_OPEN_WORDS[snap.gift.state]}, so there is nothing to run it on.`)
    const payee = recipient ?? snap.gift.sender
    recipient = payee
    const listBlocked = scenario === 'claim_sanctioned' ? await listBlocks(client, chain, snap.gift.token, payee, snap.block) : null
    const clock = clockFor(scenario, snap.time, snap.gift.expiry, floor)
    const sim = claiming
      ? await simulateClaim(client, target, giftId, snap, payee, clock.time)
      : await simulateRefund(client, target, giftId, snap, clock.time)
    const judged = verdict(scenario, target, giftId, snap, sim, payee, listBlocked)
    return Object.freeze({
      scenario,
      chain,
      ...judged,
      block: snap.block,
      blockTime: sim.time,
      recipient: payee,
      note: noteFor(scenario, judged, clock.moved, listBlocked, refusalDetail(target, sim, judged.reason)),
    })
  } catch (err) {
    return unavailableOutcome(scenario, chain, asUnavailable(err), block, recipient)
  }
}

/** Runs one scenario on the chain's demo gift in BREAK_GIFTS. See runBreakOn. */
export function runBreak(chain: BreakChain, scenario: BreakScenario, opts?: BreakOptions): Promise<BreakOutcome> {
  return runBreakOn({ ...BREAK_GIFTS[chain], chain }, scenario, opts)
}

const SYMBOL_TEXT = /^[A-Za-z0-9._-]{1,16}$/

/**
 * The chain's demo gift as the page shows it, or null when the chain has none or the id was never made. Two node
 * calls at one block. Throws BreakUnavailable when the node cannot be read or answers something odd, including a
 * token symbol that is not 1 to 16 plain letters, digits, dots, dashes or underscores (standard 3).
 */
export async function readBreakGift(chain: BreakChain): Promise<BreakGiftRead | null> {
  const target: BreakTarget = { ...BREAK_GIFTS[chain], chain }
  const giftId = target.giftId
  if (giftId === null) return null
  try {
    const client = reader(target, undefined)
    const snap = await readSnapshot(client, target, giftId)
    if (snap.gift.state === 'None') return null
    const answers = await readAll(
      client,
      [
        { target: snap.gift.token, callData: encodeFunctionData({ abi: tokenAbi, functionName: 'decimals' }) },
        { target: snap.gift.token, callData: encodeFunctionData({ abi: tokenAbi, functionName: 'symbol' }) },
      ],
      snap.block,
    )
    const decimals = decodeFunctionResult({ abi: tokenAbi, functionName: 'decimals', data: answered(answers, 0) })
    const symbol = decodeFunctionResult({ abi: tokenAbi, functionName: 'symbol', data: answered(answers, 1) })
    if (decimals > 36 || !SYMBOL_TEXT.test(symbol)) throw refuse('bad_answer')
    return Object.freeze({
      state: snap.gift.state,
      token: snap.gift.token,
      amount: snap.gift.payout,
      expiry: snap.gift.expiry,
      sender: snap.gift.sender,
      decimals,
      symbol,
      time: snap.time,
    })
  } catch (err) {
    throw asUnavailable(err)
  }
}

/**
 * Whether the demo gift's token blocks `candidate` (default DEFAULT_BLOCKED_CANDIDATE) as a receiver right now,
 * read live from the token's own list (B4). Three node calls at one block. Throws BreakUnavailable for an
 * address that does not parse, a chain with no demo gift, or any read that fails or disagrees.
 */
export async function sanctionedAddress(chain: BreakChain, candidate?: Address): Promise<Readonly<{ address: Address; blocked: boolean }>> {
  const target: BreakTarget = { ...BREAK_GIFTS[chain], chain }
  try {
    const address = parseAddress(candidate ?? DEFAULT_BLOCKED_CANDIDATE)
    const giftId = target.giftId
    if (giftId === null) throw refuse('no_gift')
    const client = reader(target, undefined)
    const snap = await readSnapshot(client, target, giftId)
    if (snap.gift.state === 'None') throw refuse('no_gift')
    return Object.freeze({ address, blocked: await listBlocks(client, chain, snap.gift.token, address, snap.block) })
  } catch (err) {
    throw asUnavailable(err)
  }
}
