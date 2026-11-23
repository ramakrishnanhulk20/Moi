import {
  BaseError,
  ContractFunctionRevertedError,
  createWalletClient,
  decodeErrorResult,
  encodeFunctionData,
  http,
  isAddress,
  isAddressEqual,
  parseEventLogs,
  size,
  type Account,
  type Address,
  type Chain,
  type Client,
  type Hash,
  type Hex,
  type Log,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { estimateL1Fee } from 'viem/op-stack'
import { b20ErrorsAbi } from './abi/b20.ts'
import { giftVaultAbi } from './abi/giftVault.ts'
import { DATA_SUFFIX, withBuilderCode } from './builderCode.ts'
import { chainFor, type Network } from './chain.ts'
import type { Env } from './env.ts'
import { boundedFetch } from './http.ts'
import {
  addDaySpend,
  clearUnsettledMark,
  giveBackDaySpend,
  readDaySpend,
  readRelayerLastSend,
  readRelayerNonce,
  readRelayerSentAt,
  readUnsettledMark,
  withLock,
  writeRelayerLastSend,
  writeRelayerNonce,
  writeRelayerSentAt,
  writeUnsettledMark,
  type LockResult,
  type Store,
  type UnsettledMark,
} from './store.ts'

/**
 * The tip the relayer pays per gas, in wei. 1,000,000 wei (0.001 gwei) is what Base Sepolia's own
 * eth_maxPriorityFeePerGas suggested on 16 November 2026, with blocks running far below their gas target, so
 * a higher tip buys nothing.
 */
export const RELAYER_PRIORITY_FEE_WEI = 1_000_000n
/** How long the relayer waits for a receipt before reporting the outcome as unknown. */
export const RECEIPT_TIMEOUT_MS = 120_000
/**
 * Covers the part of a send held under the lock: the nonce reads and the wait for a lagging node, the rare
 * replacement of a stuck send and its CANCEL_RECEIPT_TIMEOUT_MS wait, simulation, estimates, the spend
 * reservation, send and nonce write. The receipt wait runs after the lock is given up, so a dead holder blocks
 * other senders for at most this.
 */
export const RELAYER_LOCK_TTL_MS = 60_000
/** The longest a claim waits for a busy relayer lock before it answers 'relayer_busy'. */
export const RELAYER_LOCK_WAIT_MS = 10_000
/** How often a waiting caller tries the busy relayer lock again. */
export const RELAYER_LOCK_POLL_MS = 250
/**
 * How long, in chain time, a store nonce ahead of the chain's may wait for its transaction: then a nonce the node
 * never saw is reset, and a send the node holds but has not mined is stuck and is replaced.
 */
export const NONCE_SETTLE_WAIT_SECONDS = 600n
/** How much a replacement raises each fee over the send it replaces, in percent. Nodes ask for at least 10. */
export const REPLACEMENT_FEE_BUMP_PERCENT = 15n
/**
 * The gas limit of the zero-value transfer to itself that replaces a stuck send: 21,000 for the transfer plus 40
 * a byte for the Builder Code it carries (C43), the most EIP-7623 charges for a byte of call data.
 */
export const CANCEL_GAS = 21_000n + 40n * BigInt(size(DATA_SUFFIX))
/** How long the relayer waits, still holding its lock, for the replacement of a stuck send to be mined. */
export const CANCEL_RECEIPT_TIMEOUT_MS = 20_000
/**
 * How long a store nonce ahead of the chain's waits, on this machine's clock, for the node to count our last
 * send or show it by hash before the relayer calls itself unsettled. Base makes a block about every 0.2 s,
 * so a node that is merely behind catches up well inside this; the 10-minute clock still runs in chain time.
 */
export const NODE_CATCH_UP_WAIT_MS = 3_000
/** How often the pending nonce and our last send's hash are read again during that wait. */
export const NODE_CATCH_UP_POLL_MS = 250

/**
 * The share of the day's cap claims and declines may spend, in percent. C30 promises every expired gift is
 * refunded within a day, so a busy drop's claims may never spend the gas the keeper's refunds need: the last
 * 20 percent of the day is kept for refunds, which may use all of it.
 */
export const CLAIM_AND_DECLINE_CAP_PERCENT = 80n

/** The two C27 limits, from RELAYER_MAX_FEE_PER_GAS_WEI and RELAYER_DAILY_CAP_WEI. */
export type RelayerLimits = Readonly<{ maxFeePerGasWei: bigint; dailyCapWei: bigint }>

export function relayerLimits(env: Pick<Env, 'RELAYER_MAX_FEE_PER_GAS_WEI' | 'RELAYER_DAILY_CAP_WEI'>): RelayerLimits {
  return Object.freeze({ maxFeePerGasWei: env.RELAYER_MAX_FEE_PER_GAS_WEI, dailyCapWei: env.RELAYER_DAILY_CAP_WEI })
}

/** The reads the relayer makes. A viem public client for the relayer's own network answers all of them. */
export type RelayerClient = Client<Transport, Chain> &
  Pick<
    PublicClient<Transport, Chain>,
    'getTransactionCount' | 'simulateContract' | 'estimateContractGas' | 'estimateFeesPerGas' | 'waitForTransactionReceipt'
  > & {
    getBlock: (args: { blockTag: 'latest' }) => Promise<{ timestamp: bigint }>
    // Typed unknown because the relayer parses the node's answer like any other input.
    getTransaction: (args: { hash: Hash }) => Promise<unknown>
  }

/**
 * One line per relayer event that touches money or the nonce. Addresses, hashes and numbers only. On
 * 'relayer_spend_not_counted', `costWei` is the change to the day's spend that may not have landed, negative
 * for a give-back. The 'relayer_stuck_*' lines are the replacement of a stuck send: `stuckHash` is the send it
 * outbids, `txHash` the replacement, and the fee fields what the replacement pays or would have paid.
 */
export type RelayerLogLine = Readonly<{
  event:
    | 'relayer_sent'
    | 'relayer_send_failed'
    | 'relayer_spend_reserved'
    | 'relayer_spend_returned'
    | 'relayer_spent'
    | 'relayer_spend_not_counted'
    | 'relayer_nonce_not_recorded'
    | 'relayer_send_not_recorded'
    | 'relayer_node_lagging'
    | 'relayer_nonce_unsettled'
    | 'relayer_nonce_reset'
    | 'relayer_stuck_cancel_refused'
    | 'relayer_stuck_cancel_sent'
    | 'relayer_stuck_cancelled'
  chainId: number
  relayer: Address
  call?: VaultCall['functionName']
  giftId?: string
  nonce?: string
  txHash?: string
  stuckHash?: string
  costWei?: string
  day?: string
  dayTotalWei?: string
  storeNonce?: string
  chainNonce?: string
  maxFeePerGasWei?: string
  maxPriorityFeePerGasWei?: string
}>

export type RelayerDeps = Readonly<{
  chainId: number
  client: RelayerClient
  walletClient: WalletClient<Transport, Chain, Account>
  vault: Address
  store: Store
  limits: RelayerLimits
  log: (line: RelayerLogLine) => void
}>

const RELAYER_LOCK: unique symbol = Symbol('relayer lock')

/**
 * Proof that the caller holds withLock('relayer:<chainId>'). Only withRelayerLock can make one. relayVaultCall
 * calls `release` once its nonce is written, so the next sender never waits on this one's receipt.
 */
export type RelayerLock = Readonly<{
  [RELAYER_LOCK]: number
  stillHeld: () => Promise<boolean>
  release: () => Promise<boolean>
}>

export function relayerLockName(chainId: number): string {
  return `relayer:${chainId}`
}

/**
 * Runs `fn` while holding the relayer lock for `deps.chainId`, the one lock every vault call is sent under
 * (C27), for RELAYER_LOCK_TTL_MS at most. With `options.waitMs` (up to RELAYER_LOCK_WAIT_MS), a busy lock is
 * tried again every RELAYER_LOCK_POLL_MS until it is taken or that long has passed on this machine's clock,
 * which times only the wait and never stands in for chain time; without it a busy lock answers at once.
 * Answers exactly as withLock does: { ran: false, reason } when the lock is still busy or the store cannot
 * say, and `fn` then never runs. Throws on a waitMs outside 0 to RELAYER_LOCK_WAIT_MS, before any request.
 */
export async function withRelayerLock<T>(
  deps: Pick<RelayerDeps, 'store' | 'chainId'>,
  fn: (lock: RelayerLock) => Promise<T>,
  options: Readonly<{ waitMs?: number }> = {},
): Promise<LockResult<T>> {
  const waitMs = options.waitMs ?? 0
  if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > RELAYER_LOCK_WAIT_MS) {
    throw new TypeError(`waitMs must be an integer from 0 to ${RELAYER_LOCK_WAIT_MS}.`)
  }
  const giveUpAt = Date.now() + waitMs
  for (;;) {
    const result = await withLock(deps.store, relayerLockName(deps.chainId), RELAYER_LOCK_TTL_MS, (stillHeld, release) =>
      fn({ [RELAYER_LOCK]: deps.chainId, stillHeld, release }),
    )
    if (result.ran || result.reason !== 'busy' || Date.now() + RELAYER_LOCK_POLL_MS > giveUpAt) return result
    await new Promise((resolve) => setTimeout(resolve, RELAYER_LOCK_POLL_MS))
  }
}

export type ClaimToRelay = Readonly<{
  giftId: bigint
  recipient: Address
  keySignature: Hex
  deadline: bigint
  approval: Hex
}>

export type DeclineToRelay = Readonly<{ giftId: bigint; keySignature: Hex; sender: Address }>

export type RefundToRelay = Readonly<{ giftId: bigint; sender: Address }>

/** One vault call and the event that proves it worked: the gift id and the party that event must name. */
export type VaultCall =
  | Readonly<{
      functionName: 'claim'
      args: readonly [bigint, Address, Hex, bigint, Hex]
      expect: Readonly<{ event: 'GiftClaimed'; giftId: bigint; recipient: Address }>
    }>
  | Readonly<{
      functionName: 'decline'
      args: readonly [bigint, Hex]
      expect: Readonly<{ event: 'GiftDeclined'; giftId: bigint; sender: Address }>
    }>
  | Readonly<{
      functionName: 'refund'
      args: readonly [bigint]
      expect: Readonly<{ event: 'GiftRefunded'; giftId: bigint; sender: Address }>
    }>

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

export type RelayRefused = { kind: 'refused'; code: RelayRefusalCode; detail?: string }

// Typed over every code, so a new refusal code cannot be added without deciding which side of the send it is on.
const REFUSED_BEFORE_SEND: Readonly<Record<RelayRefusalCode, boolean>> = Object.freeze({
  lock_lost: true,
  relayer_unsettled: true,
  store_unavailable: true,
  rpc_unavailable: true,
  simulation_failed: true,
  gas_price_ceiling: true,
  daily_cap: true,
  reverted: false,
  no_event: false,
  timeout: false,
})

/**
 * True when relayVaultCall answers `code` only before it hands this call to the node, so the call was never sent
 * and its approval can never land through us. The replacement of an earlier stuck send may have gone out first,
 * but it carries no call. False for 'timeout' (the send may have gone out), 'reverted' and 'no_event' (it was
 * mined). False for anything that is not one of our codes.
 */
export function refusedBeforeSend(code: unknown): boolean {
  return typeof code === 'string' && Object.hasOwn(REFUSED_BEFORE_SEND, code) && REFUSED_BEFORE_SEND[code as RelayRefusalCode]
}

type Sent = { kind: 'sent'; hash: Hash; blockNumber: bigint; costWei: bigint }

export type VaultCallResult = (Sent & { event: { giftId: bigint; party: Address; amount: bigint } }) | RelayRefused
export type RelayResult = (Sent & { claimed: { giftId: bigint; recipient: Address; amount: bigint } }) | RelayRefused
export type DeclineRelayResult = (Sent & { declined: { giftId: bigint; sender: Address; amount: bigint } }) | RelayRefused
export type RefundRelayResult = (Sent & { refunded: { giftId: bigint; sender: Address; amount: bigint } }) | RelayRefused

/**
 * The relayer's wallet for one network, carrying Moi's Builder Code on every transaction it sends (C43).
 * Nonces are set on every send by relayVaultCall from the chain and the store, never counted in this
 * process's memory, so any number of server instances share one sequence.
 */
export function makeRelayerWalletClient(network: Network, rpcUrl: string, relayerKey: Hex) {
  return createWalletClient({
    account: privateKeyToAccount(relayerKey),
    chain: chainFor[network],
    transport: http(rpcUrl, { timeout: 10_000, fetchFn: boundedFetch }),
    dataSuffix: DATA_SUFFIX,
  })
}

/**
 * The one sender for every vault call the relayer makes (C27, C28). It must run inside withRelayerLock for
 * deps.chainId. In this order, and nothing is sent unless every step passes:
 * 1. the lock is ours, and it is still held right before the send ('lock_lost');
 * 2. the nonce: the chain's pending nonce and the store's are read. A store nonce ahead of the chain's may only
 *    mean the node has not counted our last send yet, so the node is asked for that send by the hash stored
 *    with its nonce: if it knows it, pending or mined, the store's nonce is used, but only for 10 minutes of
 *    chain time from the first time the store was seen ahead (the unsettled mark). Past that, while the chain's
 *    pending nonce is still below the store's nonce of that moment, the send at the chain's pending nonce is
 *    stuck and replaceStuckSend replaces it; its refusals are this call's ('gas_price_ceiling', 'daily_cap',
 *    'relayer_unsettled' while the replacement is not mined yet), and once it is mined the call goes on at the
 *    chain's nonce. If the node does not know our last send, the pending nonce and the hash are read again
 *    every NODE_CATCH_UP_POLL_MS for up to NODE_CATCH_UP_WAIT_MS; a node that catches up gives its pending
 *    nonce. Only then is the call refused ('relayer_unsettled') and the chain time it was first seen stored,
 *    and the first call 10 minutes of chain time later resets the store nonce to the chain's and goes on. A
 *    store nonce at or below the chain's means the chain's pending nonce is used;
 * 3. the call, with DATA_SUFFIX after it exactly as it will be sent (C43), is simulated at the latest block and
 *    its gas estimated ('simulation_failed', with the revert);
 * 4. maxFeePerGas from estimateFeesPerGas, refused above limits.maxFeePerGasWei ('gas_price_ceiling'), with
 *    the priority fee at RELAYER_PRIORITY_FEE_WEI;
 * 5. the day, the UTC date of the latest block's time, may not pass its cap once this call's worst case (gas
 *    limit times maxFeePerGas plus the estimated L1 fee) is added to its spend ('daily_cap'): a refund may use
 *    all of limits.dailyCapWei, a claim or a decline only CLAIM_AND_DECLINE_CAP_PERCENT of it (dayCapFor). The
 *    worst case is then added to the day's spend, still under the lock and before the send, so sends waiting
 *    on their receipts are all counted when the next one is tested; a total over the cap once added is given
 *    back and refused the same way.
 * After the node takes the transaction the store's nonce becomes nonce + 1, the nonce and hash are stored as
 * the last send and as the send at that nonce (writeRelayerSentAt), and the lock is given up (lock.release),
 * so the next sender never waits on this receipt. After
 * the receipt its real cost (gasUsed times effectiveGasPrice plus the receipt's l1Fee) less the worst case is
 * added to the day's spend, which leaves the day counting the real cost; a send whose outcome is unknown keeps
 * its worst case counted, and a call refused after its reservation but before the send gives all of it back.
 * 'sent' comes back only when the mined receipt succeeded and holds the vault's own `expect.event` for that gift
 * and party.
 * Refused also with 'store_unavailable' or 'rpc_unavailable' when a read it needs fails, 'reverted' or
 * 'no_event' after a mined receipt, and 'timeout' when the outcome is unknown: the transaction may still land,
 * so the caller checks the chain before treating it as failed. The hash is in `detail` whenever one exists.
 * Throws TypeError, before anything is read, when a client is on another chain or `expect` names another
 * gift or recipient than `args`.
 */
export async function relayVaultCall(deps: RelayerDeps, lock: RelayerLock, call: VaultCall): Promise<VaultCallResult> {
  checkCall(deps, call)
  const { client, walletClient, vault, store, chainId, limits } = deps
  const account = walletClient.account
  const relayer = account.address
  const note = (line: Omit<RelayerLogLine, 'chainId' | 'relayer' | 'call' | 'giftId'>) =>
    deps.log({ chainId, relayer, call: call.functionName, giftId: call.expect.giftId.toString(), ...line })

  // C27: every send goes through the one relayer lock, so two instances never pick the same nonce.
  if (lock?.[RELAYER_LOCK] !== chainId) return refused('lock_lost', 'not the relayer lock for this chain')

  // C27: the nonce comes from the chain and the store together, never from this process's memory.
  let block: { timestamp: bigint }
  let pending: bigint
  try {
    block = await client.getBlock({ blockTag: 'latest' })
    pending = BigInt(await client.getTransactionCount({ address: relayer, blockTag: 'pending' }))
  } catch {
    return refused('rpc_unavailable', 'nonce')
  }
  const cap = dayCapFor(call.functionName, limits.dailyCapWei)
  const nonceState = await reconcileNonce(deps, lock, block.timestamp, pending, NONCE_SETTLE_WAIT_SECONDS, cap)
  if (nonceState.kind === 'waiting') {
    return refused('relayer_unsettled', `store ${nonceState.storeNonce}, chain ${nonceState.chainNonce}`)
  }
  if (nonceState.kind === 'replacing') {
    return refused('relayer_unsettled', `replacing the send stuck at nonce ${nonceState.nonce}`)
  }
  if (nonceState.kind !== 'settled' && nonceState.kind !== 'reset') {
    return refused(nonceState.kind, ('detail' in nonceState ? nonceState.detail : undefined) ?? 'nonce')
  }
  const nonce = nonceState.kind === 'settled' ? nonceState.next : nonceState.chainNonce

  // C27: simulate at the latest block first, and set our own gas limit from the estimate plus 20 percent.
  const ops = contractOps(deps, call)
  let gas: bigint
  try {
    await ops.simulate()
    gas = ((await ops.estimateGas()) * 6n + 4n) / 5n
  } catch (error) {
    return refused('simulation_failed', revertName(error))
  }

  // C27: a fee spike above our ceiling waits rather than paying it.
  let maxFeePerGas: bigint
  try {
    const fees = await client.estimateFeesPerGas()
    maxFeePerGas = fees.maxFeePerGas > RELAYER_PRIORITY_FEE_WEI ? fees.maxFeePerGas : RELAYER_PRIORITY_FEE_WEI
  } catch {
    return refused('rpc_unavailable', 'fees')
  }
  if (maxFeePerGas > limits.maxFeePerGasWei) {
    return refused('gas_price_ceiling', `${maxFeePerGas} wei over ${limits.maxFeePerGasWei}`)
  }

  // C27: the daily cap counts the L1 data fee, and the day is chain time, never this server's clock. The L1
  // fee is priced on the call data with the Builder Code, the bytes that are actually posted (C43).
  const day = utcDay(block.timestamp)
  let l1Fee: bigint
  try {
    l1Fee = await estimateL1Fee(client, {
      account,
      chain: client.chain,
      to: vault,
      data: ops.data,
      gas,
      maxFeePerGas,
      maxPriorityFeePerGas: RELAYER_PRIORITY_FEE_WEI,
      nonce: Number(nonce),
    })
  } catch {
    return refused('rpc_unavailable', 'l1_fee')
  }
  const worstCase = gas * maxFeePerGas + l1Fee
  const spent = await readDaySpend(store, chainId, day)
  if (spent === 'store_unavailable') return refused('store_unavailable', 'day_spend')
  const overCap = (total: bigint) =>
    refused('daily_cap', `${day}: ${total - worstCase} spent + ${worstCase} worst case over ${cap} for a ${call.functionName}`)
  if (spent + worstCase > cap) return overCap(spent + worstCase)

  // C27: the worst case is counted before the send, under the lock, so sends still waiting for their receipts
  // are in the spend the next sender tests. The total INCRBY answers with is tested again, so a holder whose
  // lock expired between the read and the add can never pass the cap together with the next holder.
  const reserved = await addDaySpend(store, chainId, day, worstCase)
  if (reserved === 'store_unavailable') {
    // The add may still have landed; leaving it counted errs toward sending less.
    note({ event: 'relayer_spend_not_counted', day, costWei: worstCase.toString() })
    return refused('store_unavailable', 'day_spend')
  }
  note({ event: 'relayer_spend_reserved', day, costWei: worstCase.toString(), dayTotalWei: reserved.toString() })
  const giveBack = async () => {
    const total = await giveBackDaySpend(store, chainId, day, worstCase)
    if (total === 'store_unavailable') note({ event: 'relayer_spend_not_counted', day, costWei: (-worstCase).toString() })
    else note({ event: 'relayer_spend_returned', day, costWei: worstCase.toString(), dayTotalWei: total.toString() })
  }
  if (reserved > cap) {
    await giveBack()
    return overCap(reserved)
  }

  // C27: a lock that expired since step 1 may already belong to another sender with this same nonce.
  if (!(await lock.stillHeld())) {
    await giveBack()
    return refused('lock_lost', 'expired before the send')
  }

  // The worst case is already counted, so settling a receipt only ever moves the day to the real cost.
  const settleSpend = async (costWei: bigint) => {
    const change = costWei - worstCase
    const total = change > 0n ? await addDaySpend(store, chainId, day, change) : await giveBackDaySpend(store, chainId, day, -change)
    if (total === 'store_unavailable') note({ event: 'relayer_spend_not_counted', day, costWei: change.toString() })
    else note({ event: 'relayer_spent', day, costWei: costWei.toString(), dayTotalWei: total.toString() })
  }
  const recordNonce = async () => {
    if ((await writeRelayerNonce(store, chainId, relayer, nonce + 1n)) !== 'written') {
      note({ event: 'relayer_nonce_not_recorded', nonce: nonce.toString() })
    }
  }

  let hash: Hash
  try {
    hash = await ops.write({ gas, maxFeePerGas, maxPriorityFeePerGas: RELAYER_PRIORITY_FEE_WEI, nonce: Number(nonce) })
  } catch {
    // C27: a failed send does not prove nothing went out (the node may have taken it before the reply was
    // lost), so the nonce is treated as used and the worst case stays counted, which errs toward sending less.
    note({ event: 'relayer_send_failed', nonce: nonce.toString() })
    await recordNonce()
    await lock.release()
    return refused('timeout', 'send failed, outcome unknown')
  }
  await recordNonce()
  // C27: the hash lets the next sender ask a node that has not counted this send yet whether it has seen it.
  if ((await writeRelayerLastSend(store, chainId, relayer, { nonce, hash })) !== 'written') {
    note({ event: 'relayer_send_not_recorded', nonce: nonce.toString(), txHash: hash })
  }
  // C27: kept by nonce too, so if this send sticks there its replacement can read it back and outbid it.
  if ((await writeRelayerSentAt(store, chainId, relayer, { nonce, hash })) !== 'written') {
    note({ event: 'relayer_send_not_recorded', nonce: nonce.toString(), txHash: hash })
  }
  // The next sender reads the chain's pending nonce, our store nonce and this send's hash, so it needs nothing
  // more from this one; a drop launch's claims queue on one send each, never on a receipt.
  await lock.release()
  note({ event: 'relayer_sent', nonce: nonce.toString(), txHash: hash })

  let receipt: Awaited<ReturnType<typeof client.waitForTransactionReceipt>>
  try {
    receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS })
  } catch {
    // C27: the transaction may still land, so its worst case stays counted.
    return refused('timeout', hash)
  }
  // C27: the cap counts what the receipt says was paid. Base receipts carry l1Fee; a node that leaves it out
  // gets our estimate counted instead of nothing. The receipt's l1Fee can be above the estimate when the L1
  // price moved, and that difference is added, so the day always ends at the real cost.
  const receiptL1Fee = (receipt as { l1Fee?: unknown }).l1Fee
  const costWei = receipt.gasUsed * receipt.effectiveGasPrice + (typeof receiptL1Fee === 'bigint' ? receiptL1Fee : l1Fee)
  await settleSpend(costWei)
  if (receipt.status !== 'success') return refused('reverted', hash)

  // C28: success only from the vault's own event in the mined receipt, never from the transaction status alone.
  const event = expectedEvent(vault, call, receipt.logs)
  if (event === undefined) return refused('no_event', hash)
  return { kind: 'sent', hash, blockNumber: receipt.blockNumber, costWei, event }
}

/**
 * Relays one approved claim through relayVaultCall. 'sent' only with the vault's GiftClaimed for this gift
 * and recipient; every refusal is relayVaultCall's.
 */
export async function relayClaim(deps: RelayerDeps, lock: RelayerLock, a: ClaimToRelay): Promise<RelayResult> {
  const result = await relayVaultCall(deps, lock, {
    functionName: 'claim',
    args: [a.giftId, a.recipient, a.keySignature, a.deadline, a.approval],
    expect: { event: 'GiftClaimed', giftId: a.giftId, recipient: a.recipient },
  })
  if (result.kind !== 'sent') return result
  const { event, ...sent } = result
  return { ...sent, claimed: { giftId: event.giftId, recipient: event.party, amount: event.amount } }
}

/**
 * Relays a personal gift's decline, signed by its claim key, through relayVaultCall. 'sent' only with the
 * vault's GiftDeclined for this gift and `sender`, the gift's own sender; every refusal is relayVaultCall's.
 */
export async function relayDecline(deps: RelayerDeps, lock: RelayerLock, a: DeclineToRelay): Promise<DeclineRelayResult> {
  const result = await relayVaultCall(deps, lock, {
    functionName: 'decline',
    args: [a.giftId, a.keySignature],
    expect: { event: 'GiftDeclined', giftId: a.giftId, sender: a.sender },
  })
  if (result.kind !== 'sent') return result
  const { event, ...sent } = result
  return { ...sent, declined: { giftId: event.giftId, sender: event.party, amount: event.amount } }
}

/**
 * Relays an expired gift's refund through relayVaultCall. 'sent' only with the vault's GiftRefunded for this
 * gift and `sender`, the gift's own sender; every refusal is relayVaultCall's.
 */
export async function relayRefund(deps: RelayerDeps, lock: RelayerLock, a: RefundToRelay): Promise<RefundRelayResult> {
  const result = await relayVaultCall(deps, lock, {
    functionName: 'refund',
    args: [a.giftId],
    expect: { event: 'GiftRefunded', giftId: a.giftId, sender: a.sender },
  })
  if (result.kind !== 'sent') return result
  const { event, ...sent } = result
  return { ...sent, refunded: { giftId: event.giftId, sender: event.party, amount: event.amount } }
}

export type SettleResult =
  | { kind: 'settled'; chainNonce: bigint }
  | { kind: 'waiting'; storeNonce: bigint; chainNonce: bigint; since: bigint }
  | { kind: 'reset'; storeNonce: bigint; chainNonce: bigint }
  | { kind: 'replacing'; nonce: bigint; hash?: Hash }
  | { kind: 'lock_lost' }
  | { kind: 'store_unavailable' }
  | { kind: 'rpc_unavailable'; detail?: string }
  | { kind: 'gas_price_ceiling' | 'daily_cap'; detail: string }
  | { kind: 'busy' }

// `next` is the nonce the next send uses: the chain's pending nonce, or the store's when the node has seen our
// last send but not counted it yet.
type NonceState =
  | { kind: 'settled'; chainNonce: bigint; next: bigint }
  | Exclude<SettleResult, { kind: 'settled' } | { kind: 'busy' }>

/**
 * Settles a store nonce left ahead of the chain (C27), under the relayer lock. When the store's nonce is above
 * the chain's pending nonce, the node is first given NODE_CATCH_UP_WAIT_MS to count our last send or show it by
 * the hash stored with it, exactly as relayVaultCall does. If it does neither, the first sighting stores the
 * latest block's time ('waiting'); once no transaction with that nonce has appeared for `waitSeconds` of chain
 * time (NONCE_SETTLE_WAIT_SECONDS, ten minutes, unless a test shortens it), the store's nonce is reset to the
 * chain's pending nonce and the reset is logged ('reset'). A node that shows our last send is trusted for the
 * same `waitSeconds` from the first sighting ('settled', the mark kept); past it the send at the chain's pending
 * nonce is replaced by replaceStuckSend, which may use the whole day's cap, as the refunds this serves may, and
 * answers 'reset' once the replacement is mined, 'replacing' while it is not, or its own refusal. 'settled' for
 * a store nonce at or below the chain's, and any old mark is then removed.
 * 'busy' when another holder has the relayer lock; 'store_unavailable' or 'rpc_unavailable' when a read or
 * write fails, which changes nothing that matters: the next call settles it.
 */
export async function settleRelayerNonce(
  deps: RelayerDeps,
  options: Readonly<{ waitSeconds?: bigint }> = {},
): Promise<SettleResult> {
  const waitSeconds = options.waitSeconds ?? NONCE_SETTLE_WAIT_SECONDS
  if (typeof waitSeconds !== 'bigint' || waitSeconds < 0n) throw new TypeError('waitSeconds must be a whole number of seconds.')
  const ran = await withRelayerLock(deps, async (lock): Promise<SettleResult> => {
    const relayer = deps.walletClient.account.address
    let chainNow: bigint
    let pending: bigint
    try {
      chainNow = (await deps.client.getBlock({ blockTag: 'latest' })).timestamp
      pending = BigInt(await deps.client.getTransactionCount({ address: relayer, blockTag: 'pending' }))
    } catch {
      return { kind: 'rpc_unavailable' }
    }
    const state = await reconcileNonce(deps, lock, chainNow, pending, waitSeconds, deps.limits.dailyCapWei)
    if (state.kind !== 'settled') return state
    // A store nonce still ahead, on a node that holds our last send, keeps its mark so its wait keeps running.
    if (state.next !== state.chainNonce) return { kind: 'settled', chainNonce: state.chainNonce }
    const mark = await readUnsettledMark(deps.store, deps.chainId, relayer)
    if (mark === 'store_unavailable') return { kind: 'store_unavailable' }
    if (mark !== undefined && (await clearUnsettledMark(deps.store, deps.chainId, relayer, mark)) !== 'cleared') {
      return { kind: 'store_unavailable' }
    }
    return { kind: 'settled', chainNonce: state.chainNonce }
  })
  if (!ran.ran) return { kind: ran.reason }
  return ran.value
}

// Steps of rule 2 shared by relayVaultCall and settleRelayerNonce, always under the relayer lock. The mark
// names the store nonce of the moment it was set, every nonce below which had already been handed to the node,
// so only that nonce's own wait can end in a reset, and a wait on a node holding our sends runs on while the
// chain's pending nonce is still below it. `cap` is the day's cap for the call this serves.
async function reconcileNonce(
  deps: RelayerDeps,
  lock: RelayerLock,
  chainNow: bigint,
  firstPending: bigint,
  waitSeconds: bigint,
  cap: bigint,
): Promise<NonceState> {
  const { store, chainId } = deps
  const relayer = deps.walletClient.account.address
  const stored = await readRelayerNonce(store, chainId, relayer)
  if (stored === 'store_unavailable') return { kind: 'store_unavailable' }
  if (stored === undefined || stored <= firstPending) return { kind: 'settled', chainNonce: firstPending, next: firstPending }

  const node = await awaitNode(deps, stored, firstPending)
  if (node.kind === 'store_unavailable') return node
  const pending = node.pending
  if (node.kind === 'caught_up') return { kind: 'settled', chainNonce: pending, next: pending }

  const mark = await readUnsettledMark(store, chainId, relayer)
  if (mark === 'store_unavailable') return { kind: 'store_unavailable' }
  if (node.kind === 'knows_last_send') {
    deps.log({
      event: 'relayer_node_lagging',
      chainId,
      relayer,
      storeNonce: stored.toString(),
      chainNonce: pending.toString(),
      txHash: node.hash,
    })
    // C27: a node that holds our sends but has not mined them is trusted only for `waitSeconds` of chain time,
    // or one send that never lands would hold every claim behind it for good.
    const sameWait = mark !== undefined && pending < mark.nonce && mark.nonce <= stored
    if (!sameWait) {
      if ((await writeUnsettledMark(store, chainId, relayer, { nonce: stored, since: chainNow })) !== 'written') {
        return { kind: 'store_unavailable' }
      }
      return { kind: 'settled', chainNonce: pending, next: stored }
    }
    if (chainNow < mark.since || chainNow - mark.since < waitSeconds) return { kind: 'settled', chainNonce: pending, next: stored }
    return replaceStuckSend(deps, lock, { nonce: pending, stored, mark, chainNow, cap })
  }

  if (mark === undefined || mark.nonce !== stored) {
    if ((await writeUnsettledMark(store, chainId, relayer, { nonce: stored, since: chainNow })) !== 'written') {
      return { kind: 'store_unavailable' }
    }
    deps.log({ event: 'relayer_nonce_unsettled', chainId, relayer, storeNonce: stored.toString(), chainNonce: pending.toString() })
    return { kind: 'waiting', storeNonce: stored, chainNonce: pending, since: chainNow }
  }
  if (chainNow < mark.since || chainNow - mark.since < waitSeconds) {
    return { kind: 'waiting', storeNonce: stored, chainNonce: pending, since: mark.since }
  }
  if (!(await lock.stillHeld())) return { kind: 'lock_lost' }
  if ((await writeRelayerNonce(store, chainId, relayer, pending)) !== 'written') return { kind: 'store_unavailable' }
  await clearUnsettledMark(store, chainId, relayer, mark)
  deps.log({ event: 'relayer_nonce_reset', chainId, relayer, storeNonce: stored.toString(), chainNonce: pending.toString() })
  return { kind: 'reset', storeNonce: stored, chainNonce: pending }
}

/** At least REPLACEMENT_FEE_BUMP_PERCENT more than `fee`, rounded up. */
function outbid(fee: bigint): bigint {
  return (fee * (100n + REPLACEMENT_FEE_BUMP_PERCENT) + 99n) / 100n
}

const larger = (a: bigint, b: bigint) => (a > b ? a : b)

/**
 * Replaces our send stuck at `s.nonce`, the chain's pending nonce, with a zero-value transfer to the relayer
 * itself at that nonce (C27), under the relayer lock. The stuck send is found by the hash stored under its nonce
 * (readRelayerSentAt) and read back from the node; both its maxFeePerGas and its maxPriorityFeePerGas are raised
 * by REPLACEMENT_FEE_BUMP_PERCENT, no lower than today's estimate and RELAYER_PRIORITY_FEE_WEI, and with no
 * stuck send to read, today's estimate and RELAYER_PRIORITY_FEE_WEI are what is outbid. The transfer carries the
 * Builder Code (C43) with gas limit CANCEL_GAS. In order, and nothing is sent unless every step passes:
 * - a maxFeePerGas above limits.maxFeePerGasWei is refused and logged ('gas_price_ceiling');
 * - its worst case, gas limit times maxFeePerGas plus the estimated L1 fee, is reserved against `s.cap` for the
 *   day of `s.chainNow` exactly as a vault call's is ('daily_cap', 'store_unavailable'), and given back if the
 *   lock was lost before the send ('lock_lost');
 * - the send, whose hash then replaces the stuck one's under that nonce, so a second try outbids this one;
 * - the receipt, waited for up to CANCEL_RECEIPT_TIMEOUT_MS ('replacing' while it is not mined, or the send
 *   failed, the worst case then still counted), after which the day's spend moves to the real cost;
 * - the chain's pending nonce, read again for up to NODE_CATCH_UP_WAIT_MS until it reaches the store's, so sends
 *   queued behind the stuck one that now land are counted, and never below `s.nonce + 1`, becomes the store
 *   nonce, and the mark is cleared ('reset').
 * The claim that was stuck can no longer land, so its approval ends unclaimed and, being a relayer approval,
 * costs its person nothing (C20).
 */
async function replaceStuckSend(
  deps: RelayerDeps,
  lock: RelayerLock,
  s: Readonly<{ nonce: bigint; stored: bigint; mark: UnsettledMark; chainNow: bigint; cap: bigint }>,
): Promise<NonceState> {
  const { client, walletClient, store, chainId, limits } = deps
  const account = walletClient.account
  const relayer = account.address
  const note = (line: Omit<RelayerLogLine, 'chainId' | 'relayer' | 'nonce'>) =>
    deps.log({ chainId, relayer, nonce: s.nonce.toString(), ...line })

  const stuckHash = await readRelayerSentAt(store, chainId, relayer, s.nonce)
  if (stuckHash === 'store_unavailable') return { kind: 'store_unavailable' }
  const stuck = stuckHash === undefined ? undefined : await ownTransaction(deps, stuckHash, s.nonce)
  const stuckFees = feesOf(stuck)
  let estimate: bigint
  try {
    estimate = larger((await client.estimateFeesPerGas()).maxFeePerGas, RELAYER_PRIORITY_FEE_WEI)
  } catch {
    return { kind: 'rpc_unavailable', detail: 'fees' }
  }
  const beaten = stuckFees ?? { maxFeePerGas: estimate, maxPriorityFeePerGas: RELAYER_PRIORITY_FEE_WEI }
  const maxPriorityFeePerGas = larger(outbid(beaten.maxPriorityFeePerGas), RELAYER_PRIORITY_FEE_WEI)
  const maxFeePerGas = larger(larger(outbid(beaten.maxFeePerGas), estimate), maxPriorityFeePerGas)
  const fees = { maxFeePerGasWei: maxFeePerGas.toString(), maxPriorityFeePerGasWei: maxPriorityFeePerGas.toString() }
  const stuckLine = stuckFees === undefined || stuckHash === undefined ? {} : { stuckHash }
  if (maxFeePerGas > limits.maxFeePerGasWei) {
    note({ event: 'relayer_stuck_cancel_refused', ...stuckLine, ...fees })
    return { kind: 'gas_price_ceiling', detail: `replacing nonce ${s.nonce} needs ${maxFeePerGas} wei over ${limits.maxFeePerGasWei}` }
  }

  const day = utcDay(s.chainNow)
  const sendFields = { gas: CANCEL_GAS, maxFeePerGas, maxPriorityFeePerGas, nonce: Number(s.nonce) }
  let l1Fee: bigint
  try {
    l1Fee = await estimateL1Fee(client, { account, chain: client.chain, to: relayer, value: 0n, data: DATA_SUFFIX, ...sendFields })
  } catch {
    return { kind: 'rpc_unavailable', detail: 'l1_fee' }
  }
  const worstCase = CANCEL_GAS * maxFeePerGas + l1Fee
  const overCap = { kind: 'daily_cap', detail: `${day}: replacing nonce ${s.nonce} would pass ${s.cap}` } as const
  const spent = await readDaySpend(store, chainId, day)
  if (spent === 'store_unavailable') return { kind: 'store_unavailable' }
  if (spent + worstCase > s.cap) return overCap
  const reserved = await addDaySpend(store, chainId, day, worstCase)
  if (reserved === 'store_unavailable') {
    note({ event: 'relayer_spend_not_counted', day, costWei: worstCase.toString() })
    return { kind: 'store_unavailable' }
  }
  note({ event: 'relayer_spend_reserved', day, costWei: worstCase.toString(), dayTotalWei: reserved.toString() })
  const moveSpend = async (change: bigint, event: 'relayer_spend_returned' | 'relayer_spent', costWei: bigint) => {
    const total = change > 0n ? await addDaySpend(store, chainId, day, change) : await giveBackDaySpend(store, chainId, day, -change)
    if (total === 'store_unavailable') note({ event: 'relayer_spend_not_counted', day, costWei: change.toString() })
    else note({ event, day, costWei: costWei.toString(), dayTotalWei: total.toString() })
  }
  if (reserved > s.cap || !(await lock.stillHeld())) {
    await moveSpend(-worstCase, 'relayer_spend_returned', worstCase)
    return reserved > s.cap ? overCap : { kind: 'lock_lost' }
  }

  let hash: Hash
  try {
    hash = await walletClient.sendTransaction({ account, chain: walletClient.chain, to: relayer, value: 0n, dataSuffix: DATA_SUFFIX, ...sendFields })
  } catch {
    // As with any send, a failure does not prove nothing went out, so the worst case stays counted.
    note({ event: 'relayer_send_failed' })
    return { kind: 'replacing', nonce: s.nonce }
  }
  if ((await writeRelayerSentAt(store, chainId, relayer, { nonce: s.nonce, hash })) !== 'written') {
    note({ event: 'relayer_send_not_recorded', txHash: hash })
  }
  note({ event: 'relayer_stuck_cancel_sent', txHash: hash, ...stuckLine, ...fees })

  let receipt: Awaited<ReturnType<typeof client.waitForTransactionReceipt>>
  try {
    receipt = await client.waitForTransactionReceipt({ hash, timeout: CANCEL_RECEIPT_TIMEOUT_MS })
  } catch {
    return { kind: 'replacing', nonce: s.nonce, hash }
  }
  const receiptL1Fee = (receipt as { l1Fee?: unknown }).l1Fee
  const costWei = receipt.gasUsed * receipt.effectiveGasPrice + (typeof receiptL1Fee === 'bigint' ? receiptL1Fee : l1Fee)
  await moveSpend(costWei - worstCase, 'relayer_spent', costWei)

  let chainNonce = s.nonce + 1n
  const giveUpAt = Date.now() + NODE_CATCH_UP_WAIT_MS
  for (;;) {
    try {
      chainNonce = larger(BigInt(await client.getTransactionCount({ address: relayer, blockTag: 'pending' })), chainNonce)
    } catch {
      // The last answer stands.
    }
    if (chainNonce >= s.stored || Date.now() + NODE_CATCH_UP_POLL_MS > giveUpAt) break
    await new Promise((resolve) => setTimeout(resolve, NODE_CATCH_UP_POLL_MS))
  }
  if (!(await lock.stillHeld())) return { kind: 'lock_lost' }
  if ((await writeRelayerNonce(store, chainId, relayer, chainNonce)) !== 'written') return { kind: 'store_unavailable' }
  await clearUnsettledMark(store, chainId, relayer, s.mark)
  note({ event: 'relayer_stuck_cancelled', txHash: hash, storeNonce: s.stored.toString(), chainNonce: chainNonce.toString() })
  return { kind: 'reset', storeNonce: s.stored, chainNonce }
}

type NodeView =
  | { kind: 'caught_up' | 'behind'; pending: bigint }
  | { kind: 'knows_last_send'; pending: bigint; hash: Hash }
  | { kind: 'store_unavailable' }

// A store nonce ahead of the chain's is first given a short wait on this machine's clock, which times only the
// wait: a node behind its peers has not counted our last send yet, but may already hold it. Only the send that
// used `stored - 1` can explain that gap, so a stored send for any other nonce gives no hash to ask about, and
// the wait rests on the pending nonce alone. A failed read never counts as caught up.
async function awaitNode(deps: RelayerDeps, stored: bigint, firstPending: bigint): Promise<NodeView> {
  const relayer = deps.walletClient.account.address
  const last = await readRelayerLastSend(deps.store, deps.chainId, relayer)
  if (last === 'store_unavailable') return { kind: 'store_unavailable' }
  const hash = last !== undefined && last.nonce === stored - 1n ? last.hash : undefined
  const giveUpAt = Date.now() + NODE_CATCH_UP_WAIT_MS
  let pending = firstPending
  for (;;) {
    if (pending >= stored) return { kind: 'caught_up', pending }
    if (hash !== undefined && (await nodeHolds(deps, hash, stored - 1n))) return { kind: 'knows_last_send', pending, hash }
    if (Date.now() + NODE_CATCH_UP_POLL_MS > giveUpAt) return { kind: 'behind', pending }
    await new Promise((resolve) => setTimeout(resolve, NODE_CATCH_UP_POLL_MS))
    try {
      pending = BigInt(await deps.client.getTransactionCount({ address: relayer, blockTag: 'pending' }))
    } catch {
      // The last answer stands.
    }
  }
}

async function nodeHolds(deps: RelayerDeps, hash: Hash, nonce: bigint): Promise<boolean> {
  return (await ownTransaction(deps, hash, nonce)) !== undefined
}

// Standard 3: the node's answer is read like any input, so only our own transaction at that nonce and hash
// counts, and anything else, a throw included, means the node does not hold it.
async function ownTransaction(deps: RelayerDeps, hash: Hash, nonce: bigint): Promise<Record<string, unknown> | undefined> {
  try {
    const tx: unknown = await deps.client.getTransaction({ hash })
    if (typeof tx !== 'object' || tx === null) return undefined
    const { hash: seen, from, nonce: used } = tx as { hash?: unknown; from?: unknown; nonce?: unknown }
    const ours =
      typeof seen === 'string' &&
      seen.toLowerCase() === hash.toLowerCase() &&
      typeof from === 'string' &&
      isAddress(from, { strict: false }) &&
      isAddressEqual(from, deps.walletClient.account.address) &&
      typeof used === 'number' &&
      Number.isSafeInteger(used) &&
      BigInt(used) === nonce
    return ours ? (tx as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

// Both fee fields of an EIP-1559 transaction as whole wei, or undefined when either is missing or malformed.
function feesOf(tx: Record<string, unknown> | undefined): { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | undefined {
  const maxFeePerGas = tx?.maxFeePerGas
  const maxPriorityFeePerGas = tx?.maxPriorityFeePerGas
  if (typeof maxFeePerGas !== 'bigint' || typeof maxPriorityFeePerGas !== 'bigint') return undefined
  if (maxFeePerGas < 0n || maxPriorityFeePerGas < 0n) return undefined
  return { maxFeePerGas, maxPriorityFeePerGas }
}

/**
 * The most the day's spend may reach once a call of this kind is counted: all of `dailyCapWei` for a refund,
 * CLAIM_AND_DECLINE_CAP_PERCENT of it, rounded down, for a claim or a decline. Both share one day counter, so
 * claims and declines can never use the share kept for refunds (C30).
 */
export function dayCapFor(functionName: VaultCall['functionName'], dailyCapWei: bigint): bigint {
  if (functionName === 'refund') return dailyCapWei
  return (dailyCapWei * CLAIM_AND_DECLINE_CAP_PERCENT) / 100n
}

const LAST_DAY_SECONDS = 253_402_300_799n

/** The UTC date, YYYY-MM-DD, of a block time in seconds: the day the relayer's spend is counted under. */
export function utcDay(timestamp: bigint): string {
  if (typeof timestamp !== 'bigint' || timestamp < 0n || timestamp > LAST_DAY_SECONDS) {
    throw new RangeError('timestamp must be block seconds within years 1970 to 9999.')
  }
  return new Date(Number(timestamp) * 1000).toISOString().slice(0, 10)
}

function refused(code: RelayRefusalCode, detail?: string): RelayRefused {
  return detail === undefined ? { kind: 'refused', code } : { kind: 'refused', code, detail }
}

function checkCall(deps: RelayerDeps, call: VaultCall): void {
  if (deps.walletClient.chain?.id !== deps.chainId || deps.client.chain?.id !== deps.chainId) {
    throw new TypeError('The relayer clients must be on deps.chainId.')
  }
  if (call.args[0] !== call.expect.giftId) throw new TypeError('expect must name the gift the call acts on.')
  if (call.functionName === 'claim' && !isAddressEqual(call.args[1], call.expect.recipient)) {
    throw new TypeError('expect must name the recipient the claim pays.')
  }
}

type SendFields = Readonly<{ gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; nonce: number }>

type ContractOps = Readonly<{
  /** The call data as sent: the encoded call followed by DATA_SUFFIX. */
  data: Hex
  simulate: () => Promise<unknown>
  estimateGas: () => Promise<bigint>
  write: (fields: SendFields) => Promise<Hash>
}>

// viem types each contract call by its function name, so each vault function gets its own fully typed request.
// The Builder Code is passed on every simulate, estimate and send, not left to the wallet client, so a wallet
// built anywhere else still sends it and what was simulated is byte for byte what is sent (C43). A per-call
// suffix replaces the client's own, so it is never added twice.
function contractOps(deps: RelayerDeps, call: VaultCall): ContractOps {
  const { client, walletClient, vault } = deps
  const account = walletClient.account
  const chain = walletClient.chain
  const dataSuffix = DATA_SUFFIX
  switch (call.functionName) {
    case 'claim': {
      const request = { address: vault, abi: giftVaultAbi, functionName: 'claim', args: call.args, account } as const
      return {
        data: withBuilderCode(encodeFunctionData(request)),
        simulate: () => client.simulateContract({ ...request, dataSuffix }),
        estimateGas: () => client.estimateContractGas({ ...request, dataSuffix }),
        write: (fields) => walletClient.writeContract({ ...request, chain, dataSuffix, ...fields }),
      }
    }
    case 'decline': {
      const request = { address: vault, abi: giftVaultAbi, functionName: 'decline', args: call.args, account } as const
      return {
        data: withBuilderCode(encodeFunctionData(request)),
        simulate: () => client.simulateContract({ ...request, dataSuffix }),
        estimateGas: () => client.estimateContractGas({ ...request, dataSuffix }),
        write: (fields) => walletClient.writeContract({ ...request, chain, dataSuffix, ...fields }),
      }
    }
    case 'refund': {
      const request = { address: vault, abi: giftVaultAbi, functionName: 'refund', args: call.args, account } as const
      return {
        data: withBuilderCode(encodeFunctionData(request)),
        simulate: () => client.simulateContract({ ...request, dataSuffix }),
        estimateGas: () => client.estimateContractGas({ ...request, dataSuffix }),
        write: (fields) => walletClient.writeContract({ ...request, chain, dataSuffix, ...fields }),
      }
    }
  }
}

function expectedEvent(vault: Address, call: VaultCall, logs: Log[]): { giftId: bigint; party: Address; amount: bigint } | undefined {
  const ours = logs.filter((log) => isAddressEqual(log.address, vault))
  switch (call.functionName) {
    case 'claim': {
      const found = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftClaimed', logs: ours }).find(
        (log) => log.args.giftId === call.expect.giftId && isAddressEqual(log.args.recipient, call.expect.recipient),
      )
      return found && { giftId: found.args.giftId, party: found.args.recipient, amount: found.args.amount }
    }
    case 'decline': {
      const found = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftDeclined', logs: ours }).find(
        (log) => log.args.giftId === call.expect.giftId && isAddressEqual(log.args.sender, call.expect.sender),
      )
      return found && { giftId: found.args.giftId, party: found.args.sender, amount: found.args.amount }
    }
    case 'refund': {
      const found = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftRefunded', logs: ours }).find(
        (log) => log.args.giftId === call.expect.giftId && isAddressEqual(log.args.sender, call.expect.sender),
      )
      return found && { giftId: found.args.giftId, party: found.args.sender, amount: found.args.amount }
    }
  }
}

/** The custom error a simulated call reverted with, from the vault or the token, or why there is none. */
function revertName(error: unknown): string {
  if (!(error instanceof BaseError)) return 'unknown error'
  const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError)
  if (!(reverted instanceof ContractFunctionRevertedError)) return 'rpc error'
  if (reverted.data?.errorName !== undefined) return reverted.data.errorName
  if (reverted.raw !== undefined) {
    try {
      return decodeErrorResult({ abi: b20ErrorsAbi, data: reverted.raw }).errorName
    } catch {
      return reverted.signature ?? 'unknown revert'
    }
  }
  return reverted.signature ?? 'unknown revert'
}
