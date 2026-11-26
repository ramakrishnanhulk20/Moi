import type { Address, Hex, Log } from 'viem'
import { approveAmountOf } from './approvalAsk.ts'
import { bundleFault, type GiftIntent } from './sendCheck.ts'
import type { FoundGift, Mined } from './sendChain.ts'
import type { GiftAsk, GiftBundle, GiftCall, SendAnswer } from './sendRequest.ts'
import type { MakingGift } from './sentGifts.ts'
import { walletFault, type WalletFault } from './walletFault.ts'

// The making of a gift, from the moment the sender says "send" to the moment its link can be shown. It talks to
// the wallet, the chain, the server and the browser's storage only through the four ports below, so every turn
// it can take is run in the tests with stand-ins.
//
// The order is fixed by three rules. The gift's key is saved before a wallet is asked for anything, so a closed
// tab can never lose it. A wallet that can send several calls as one all-or-nothing batch does that; any other
// wallet sends four, and after the purchase lands the server prices the gift again, because the purchase's
// time limit does not bind the gift's own call. And the gift counts as made only once it has been read back
// from the vault, open, with this key and this sender.

/** One line of the progress list. */
export type RowId = 'together' | 'allow_usdc' | 'buy' | 'recheck' | 'allow_stock' | 'seal' | 'read'

/** 'working' is a wait on the chain or on Moi with no wallet involved. */
export type RowState = 'waiting' | 'working' | 'in_wallet' | 'confirming' | 'done' | 'failed'

/** Which lines the list has: one signature, four, or the last ones only, for a gift whose stock is already bought. */
export type SendPath = 'batch' | 'plain' | 'resume'

export type SendEvent =
  | Readonly<{ kind: 'path'; path: SendPath }>
  /** `ask` is the amount an approval call allows, sent along when the wallet is first asked for it. */
  | Readonly<{ kind: 'row'; row: RowId; state: RowState; hash?: Hex; ask?: bigint | null }>
  /** The server priced the gift again after the purchase: these are the figures the gift will really have. */
  | Readonly<{ kind: 'repriced'; bundle: GiftBundle }>

/** What became of a batch: landed whole, undone whole, or not seen in time. */
export type BatchLanding = Readonly<{ kind: 'landed'; logs: readonly Log[] }> | Readonly<{ kind: 'failed' }> | Readonly<{ kind: 'unknown' }>

export type SendWalletPort = Readonly<{
  address: Address
  /** True when the wallet says it can send several calls as one all-or-nothing batch on this chain. */
  canBatch: () => Promise<boolean>
  /** Sends the calls as one batch, calls `accepted` once the wallet has taken it, then waits for it to land. Throws what the wallet threw. */
  sendBatch: (calls: readonly GiftCall[], accepted: () => void) => Promise<BatchLanding>
  /** Sends one call and answers its hash. Throws what the wallet threw. */
  sendOne: (call: GiftCall) => Promise<Hex>
}>

export type SendChainPort = Readonly<{
  now: () => Promise<bigint | undefined>
  /** Throws when the chain does not answer. */
  nextGiftId: () => Promise<bigint>
  mined: (hash: Hex) => Promise<Mined>
  giftIdFromLogs: (logs: readonly Log[]) => bigint | undefined
  readBack: (firstId: bigint, hint?: bigint) => Promise<FoundGift | undefined>
  stockBalance: () => Promise<bigint | undefined>
  revertName: (call: GiftCall, blockNumber: bigint) => Promise<string | undefined>
}>

export type SendStorePort = Readonly<{
  keep: (making: MakingGift) => boolean
  patch: (claimKey: Hex, patch: Partial<Pick<MakingGift, 'stage' | 'stoppedAt'>>) => boolean
  finish: (making: MakingGift, giftId: bigint) => boolean
}>

export type SendPorts = Readonly<{
  wallet: SendWalletPort
  chain: SendChainPort
  store: SendStorePort
  ask: (ask: GiftAsk) => Promise<SendAnswer>
}>

type JobBase = Readonly<{ ask: GiftAsk; intent: GiftIntent; ticker: string; name: string }>

/** A gift to make: from the start, with the bundle the sender was shown, or from its saved record once the stock is bought. */
export type SendJob = JobBase & (Readonly<{ bundle: GiftBundle; resume?: undefined }> | Readonly<{ resume: MakingGift }>)

/**
 * What the sender is left holding when a run stops. 'nothing': no money moved. 'stock': the stock is bought and
 * sits in their wallet, and the gift can still be finished. 'in_flight': a call that makes the gift was sent and
 * may yet land; the saved key will find it. 'unsure': the purchase was sent and not seen, so it may or may not
 * have gone through.
 */
export type Holding = 'nothing' | 'stock' | 'in_flight' | 'unsure'

export type StopReason =
  | 'no_storage'
  | 'chain_silent'
  | 'wrong_wallet'
  | 'wallet_refused'
  | 'wallet_failed'
  | 'no_fee'
  | 'batch_failed'
  | 'purchase_failed'
  | 'reverted'
  | 'unconfirmed'
  | 'server_refused'
  | 'lost_touch'
  | 'bundle_mismatch'
  | 'short_stock'
  | 'not_read_back'

export type SendStopped = Readonly<{ kind: 'stopped'; reason: StopReason; holding: Holding; code?: string }>

/** `kept` is false when the gift was made but the browser would not put it on the sent list: the link must be copied now. */
export type SendOutcome = Readonly<{ kind: 'sent'; giftId: bigint; kept: boolean }> | SendStopped

const FAULT_REASON: Readonly<Record<WalletFault, StopReason>> = {
  refused: 'wallet_refused',
  no_fee: 'no_fee',
  no_batch: 'wallet_failed',
  failed: 'wallet_failed',
}

const stopped = (reason: StopReason, holding: Holding, code?: string): SendStopped => ({ kind: 'stopped', reason, holding, ...(code === undefined ? {} : { code }) })

/**
 * Makes the gift. Every refusal, failure and loose end comes back as a 'stopped' outcome that says what the
 * sender holds; nothing is thrown. The claim key is handed to the store and to nothing else.
 */
export async function runSend(ports: SendPorts, job: SendJob, emit: (event: SendEvent) => void): Promise<SendOutcome> {
  const { wallet, chain, store } = ports
  const { ask, intent } = job
  const row = (id: RowId, state: RowState, hash?: Hex, allows?: bigint | null) => emit({ kind: 'row', row: id, state, ...(hash === undefined ? {} : { hash }), ...(allows === undefined ? {} : { ask: allows }) })

  // One call from the sender's wallet: asked for, sent, mined.
  const sendOne = async (id: RowId, call: GiftCall): Promise<Mined | Readonly<{ status: 'fault'; fault: WalletFault }>> => {
    row(id, 'in_wallet', undefined, id === 'allow_usdc' || id === 'allow_stock' ? approveAmountOf(call.data) : undefined)
    let hash: Hex
    try {
      hash = await wallet.sendOne(call)
    } catch (error) {
      row(id, 'failed')
      return { status: 'fault', fault: walletFault(error) }
    }
    row(id, 'confirming', hash)
    const mined = await chain.mined(hash)
    row(id, mined.status === 'success' ? 'done' : 'failed', hash)
    return mined
  }

  const readBack = async (making: MakingGift, hint: bigint | undefined): Promise<SendOutcome> => {
    row('read', 'working')
    const found = await chain.readBack(BigInt(making.firstId), hint)
    if (found === undefined) {
      row('read', 'failed')
      return stopped('not_read_back', 'in_flight')
    }
    const kept = store.finish(making, found.giftId)
    row('read', 'done')
    return { kind: 'sent', giftId: found.giftId, kept }
  }

  // The stock is in the sender's wallet. The server prices the gift again, and the last two calls come from
  // that fresh answer only.
  const finish = async (making: MakingGift): Promise<SendOutcome> => {
    row('recheck', 'working')
    const answer = await ports.ask(ask)
    if (answer.kind !== 'bundle') {
      row('recheck', 'failed')
      return answer.kind === 'refused' ? stopped('server_refused', 'stock', answer.code) : stopped('lost_touch', 'stock')
    }
    const fresh = answer.bundle
    if (bundleFault(fresh, intent) !== undefined) {
      row('recheck', 'failed')
      return stopped('bundle_mismatch', 'stock')
    }
    const held = await chain.stockBalance()
    if (held === undefined || held < fresh.total) {
      row('recheck', 'failed')
      return held === undefined ? stopped('chain_silent', 'stock') : stopped('short_stock', 'stock')
    }
    row('recheck', 'done')
    emit({ kind: 'repriced', bundle: fresh })

    const allowed = await sendOne('allow_stock', fresh.calls[2])
    if (allowed.status === 'fault') return stopped(FAULT_REASON[allowed.fault], 'stock')
    if (allowed.status !== 'success') return stopped(allowed.status === 'reverted' ? 'reverted' : 'unconfirmed', 'stock')

    // A wallet that says no here is not believed enough to forget the key: some say no to a call they did send.
    const sealed = await sendOne('seal', fresh.calls[3])
    if (sealed.status === 'fault') return stopped(FAULT_REASON[sealed.fault], 'stock')
    if (sealed.status === 'unknown') return stopped('unconfirmed', 'in_flight')
    if (sealed.status === 'reverted') return stopped('reverted', 'stock', await chain.revertName(fresh.calls[3], sealed.blockNumber))
    return readBack(making, chain.giftIdFromLogs(sealed.logs))
  }

  if (job.resume !== undefined) {
    if (job.resume.sender.toLowerCase() !== wallet.address.toLowerCase()) return stopped('wrong_wallet', 'stock')
    emit({ kind: 'path', path: 'resume' })
    return finish(job.resume)
  }

  const now = await chain.now()
  let firstId: bigint
  try {
    firstId = await chain.nextGiftId()
  } catch {
    return stopped('chain_silent', 'nothing')
  }
  if (now === undefined) return stopped('chain_silent', 'nothing')
  const making: MakingGift = {
    chainId: ask.chainId,
    sender: wallet.address,
    claimKey: ask.claimKey,
    firstId: firstId.toString(),
    stock: ask.stock,
    ticker: job.ticker,
    name: job.name,
    usdcIn: ask.usdcIn.toString(),
    people: ask.people,
    expiry: ask.expiry.toString(),
    note: ask.note,
    madeAt: Number(now),
    stage: 'started',
    stoppedAt: null,
  }
  if (!store.keep(making)) return stopped('no_storage', 'nothing')
  // A run that ends before the stock is bought has made no gift. Its key is not dropped on the spot, because a
  // wallet's "no" is not always true: it is marked, and let go later once the chain confirms it was never used.
  const unmade = (reason: StopReason, holding: Holding = 'nothing'): SendStopped => {
    store.patch(making.claimKey, { stoppedAt: Number(now) })
    return stopped(reason, holding)
  }

  if (await wallet.canBatch().catch(() => false)) {
    emit({ kind: 'path', path: 'batch' })
    row('together', 'in_wallet')
    let landing: BatchLanding | undefined
    try {
      landing = await wallet.sendBatch(job.bundle.calls, () => row('together', 'confirming'))
    } catch (error) {
      const fault = walletFault(error)
      // The wallet could not batch after all, and so sent nothing: the four-call way takes over.
      if (fault !== 'no_batch') {
        row('together', 'failed')
        return unmade(FAULT_REASON[fault])
      }
    }
    if (landing !== undefined) {
      if (landing.kind !== 'landed') {
        row('together', 'failed')
        return landing.kind === 'failed' ? unmade('batch_failed') : stopped('unconfirmed', 'in_flight')
      }
      row('together', 'done')
      return readBack(making, chain.giftIdFromLogs(landing.logs))
    }
  }

  emit({ kind: 'path', path: 'plain' })
  const usdc = await sendOne('allow_usdc', job.bundle.calls[0])
  if (usdc.status === 'fault') return unmade(FAULT_REASON[usdc.fault])
  if (usdc.status !== 'success') return unmade(usdc.status === 'reverted' ? 'reverted' : 'unconfirmed')

  const bought = await sendOne('buy', job.bundle.calls[1])
  if (bought.status === 'fault') return unmade(FAULT_REASON[bought.fault])
  if (bought.status === 'reverted') return unmade('purchase_failed')
  if (bought.status === 'unknown') return unmade('unconfirmed', 'unsure')

  store.patch(making.claimKey, { stage: 'bought' })
  return finish({ ...making, stage: 'bought' })
}

/** The lines of the progress list, as the page draws them. `ask` is what an approval line asks the wallet to allow, in the token's smallest units. */
export type SheetRow = Readonly<{ id: RowId; state: RowState; hash: Hex | null; ask: bigint | null }>

export type Sheet = Readonly<{ path: SendPath; rows: readonly SheetRow[] }>

const PATH_ROWS: Readonly<Record<SendPath, readonly RowId[]>> = {
  batch: ['together', 'read'],
  plain: ['allow_usdc', 'buy', 'recheck', 'allow_stock', 'seal', 'read'],
  resume: ['recheck', 'allow_stock', 'seal', 'read'],
}

/** An untouched list for a path. */
export function newSheet(path: SendPath): Sheet {
  return { path, rows: PATH_ROWS[path].map((id) => ({ id, state: 'waiting', hash: null, ask: null })) }
}

/** The list after an event: a new path starts the list over, a row event moves that row on. */
export function applyEvent(sheet: Sheet, event: SendEvent): Sheet {
  if (event.kind === 'path') return newSheet(event.path)
  if (event.kind !== 'row') return sheet
  return { ...sheet, rows: sheet.rows.map((entry) => (entry.id === event.row ? { ...entry, state: event.state, hash: event.hash ?? entry.hash, ask: event.ask ?? entry.ask } : entry)) }
}
