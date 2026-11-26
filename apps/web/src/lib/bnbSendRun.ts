import { sendGiftBatch, type BatchOutcome, type BatchStep, type BatchWallet } from '@moi/bnb/client/batch'
import { defaultSleep, recoverPendingGift, sendGift, SendGiftError, type PendingGift, type SendGiftErrorCode, type SendStep } from '@moi/bnb/client/send'
import type { WalletSigner } from '@moi/bnb/client/x402'
import { parseLink } from '@moi/bnb/gift'
import { formatUnits, getAddress, type Address, type Hex, type PublicClient } from 'viem'
import { DOLLAR_PLACES, bnbAfford, readBnbBalances, usdtForDollars, type BnbAffordance } from './bnbAfford.ts'
import { BNB_CHAIN_ID, BNB_VAULT, bnbReader } from './bnbChain.ts'
import { bnbGiftLink } from './bnbLink.ts'
import { STOPPED_WAIT } from './sendRecovery.ts'
import { dropMaking, finishMaking, keepMaking, patchMaking, storageWorks, type MakingGift } from './sentGifts.ts'

// A BNB Chain gift from the sender's own wallet. The BNB core's send code builds, checks and orders every call
// and every payment; this file only drives it and keeps the browser's records in step with it. The order is
// fixed by the claim key: it is saved before the wallet is asked to make the gift, and the gift goes on the sent
// list before the link is shown. A gift is finished the moment its link exists: Moi pays the fee to open it.
// A wallet that can send a batch is tried first, so the sender confirms once. When the core hands the gift back
// before the wallet was asked, or the wallet sent nothing, the separate steps run from the start with a new key.

/** The browser's records, as the run uses them. Each call answers whether the browser kept the change. */
export type BnbStore = Readonly<{
  works: () => boolean
  keep: (making: MakingGift) => boolean
  /** The wallet refused the gift's own call: the key is let go later, once the chain says it was never used. */
  stopped: (claimKey: Hex, at: number) => boolean
  finish: (making: MakingGift, giftId: bigint) => boolean
  drop: (claimKey: Hex) => boolean
}>

/** The records in this browser's own storage. */
export const bnbStore: BnbStore = {
  works: storageWorks,
  keep: keepMaking,
  stopped: (claimKey, at) => patchMaking(claimKey, { stoppedAt: at }),
  finish: (making, giftId) => finishMaking(making, giftId),
  drop: dropMaking,
}

/** Everything a run talks to. Tests hand in stand-ins; the page uses bnbPorts. */
export type BnbPorts = Readonly<{
  signer: WalletSigner
  reader: PublicClient
  fetch: typeof fetch
  /** The page's own origin: Moi's API is asked there, and gift links are written for it. */
  origin: string
  /** Milliseconds since the epoch. The core's send code asks for a clock; nothing in a run waits on it. */
  now: () => number
  sleep?: (ms: number) => Promise<void>
  store: BnbStore
  /**
   * The sender's wallet as the one-confirmation path uses it. Absent for a wallet that never batches. An answer of
   * null, or a throw, means this wallet does not batch and the separate steps run.
   */
  batch?: () => Promise<BatchWallet | null>
}>

/** The live ports for a signer, on the page at `origin`. */
export function bnbPorts(signer: WalletSigner, origin: string, batch?: BnbPorts['batch']): BnbPorts {
  return { signer, reader: bnbReader(), fetch: (input, init) => fetch(input, init), origin, now: Date.now, store: bnbStore, ...(batch === undefined ? {} : { batch }) }
}

/**
 * What a run tells its page, in order: the core's own steps, the steps the one-confirmation path adds, and
 * 'separate-steps', said once when that path hands the gift back and the plain steps start over. 'batch-quote' is
 * that path's own pricing step: it comes only once the wallet has said it can batch, so the page knows from then on
 * that a batch is the path.
 */
export type BnbStep = SendStep | Extract<BatchStep, { kind: 'batch' | 'batch-sent' }> | Readonly<{ kind: 'batch-quote' }> | Readonly<{ kind: 'separate-steps' }>

/** A gift as the sender set it: `dollars` in millionths of a dollar (USDT at one dollar each), `days` from 1 to 90. */
export type BnbSendInput = Readonly<{ stock: Address; ticker: string; name: string; dollars: bigint; note: string; days: number }>

/** Why a run stopped, in the core's words, and what the sender holds at that moment. */
export type BnbStop = Readonly<{ code: SendGiftErrorCode | 'no_storage'; message: string; stillHeld: string }>

/**
 * How a run ended. 'short': the wallet cannot pay for the whole gift, so nothing was asked of it. 'stopped': no
 * link exists; `keySaved` says a key is saved that recoverBnbGift may still turn into a gift. 'sent': the gift is
 * made and `link` is its only link; `kept` is false when the sent list would not take it, and then the link must
 * be copied now. Nothing is thrown.
 */
export type BnbSendOutcome =
  | Readonly<{ kind: 'short'; answer: Exclude<BnbAffordance, 'ok'> }>
  | Readonly<{ kind: 'stopped'; stop: BnbStop; keySaved: boolean }>
  | Readonly<{ kind: 'sent'; giftId: bigint; link: string; kept: boolean }>

/** What looking for a saved key came to, as Base's settleMaking answers. */
export type BnbRecovery =
  | Readonly<{ kind: 'found'; giftId: bigint; link: string; kept: boolean }>
  | Readonly<{ kind: 'in_flight' }>
  | Readonly<{ kind: 'quiet' }>
  | Readonly<{ kind: 'gone' }>
  | Readonly<{ kind: 'unreadable'; message: string }>

const NOTHING_SPENT = 'Nothing was spent.'
const UNREADABLE = 'Moi could not check that gift just now. Try again in a minute.'
// A refusal or failure of the gift's own call made no gift, as far as this run can tell.
const NOTHING_MADE: ReadonlySet<string> = new Set(['declined', 'wallet_failed', 'tx_failed'])
// After a batch the wallet did not report on, the saved key is looked up this many times, this far apart.
const FIND_TRIES = 3
const FIND_PAUSE_MS = 5_000
// Ending a generator early needs a value to return, and nobody reads this one.
const LEAVE: BatchOutcome = { kind: 'plain', reason: 'no_batch' }

const stopOf = (error: unknown): BnbStop =>
  error instanceof SendGiftError
    ? { code: error.code, message: error.message, stillHeld: error.stillHeld }
    : { code: 'unexpected', message: 'Something unexpected went wrong, so Moi stopped here.', stillHeld: 'Check your wallet before trying again: Moi could not tell how far this got.' }

const stopped = (code: BnbStop['code'], message: string, stillHeld: string, keySaved: boolean): BnbSendOutcome => ({ kind: 'stopped', stop: { code, message, stillHeld }, keySaved })

function coreDeps(ports: BnbPorts) {
  const call = ports.fetch
  return {
    // A browser's fetch refuses to run as a method of any object but the window.
    fetch: ((input, init) => call(input, init)) as typeof fetch,
    origin: ports.origin,
    signer: ports.signer,
    // The BNB package carries its own copy of viem's types, which do not match this app's copy even though the
    // reader is the same object at run time.
    publicClient: ports.reader as unknown as Parameters<typeof sendGift>[0]['publicClient'],
    vault: BNB_VAULT,
    now: ports.now,
    ...(ports.sleep === undefined ? {} : { sleep: ports.sleep }),
  }
}

/**
 * The /g/bnb link for a gift the core wrote a first-form link for. The core's link is read back first, and its
 * gift and key must be this gift and the saved key, both through the core's own parsers. Throws otherwise.
 */
function bnbLinkOf(coreLink: string, giftId: bigint, claimKey: Hex): string {
  const read = parseLink(coreLink)
  if (read.giftId !== giftId || read.claimKey !== claimKey.toLowerCase()) throw new Error('The link is not this gift with this key.')
  return bnbGiftLink(read.origin, giftId, read.claimKey)
}

function makingOf(input: BnbSendInput, pending: PendingGift): MakingGift {
  return {
    chainId: BNB_CHAIN_ID,
    sender: getAddress(pending.senderAddress),
    claimKey: pending.claimKey,
    // The BNB core finds a gift by its key among the vault's newest, so the floor is the vault's first gift.
    firstId: '1',
    stock: getAddress(input.stock),
    ticker: input.ticker,
    name: input.name,
    usdcIn: input.dollars.toString(),
    people: 1,
    // The core times the gift from the same block it names in createdAt.
    expiry: String(pending.createdAt + input.days * 86_400),
    note: pending.sealedNote,
    madeAt: pending.createdAt,
    // The BNB core has no way to resume after its purchase: a half-made BNB gift is settled by its key alone.
    stage: 'started',
    stoppedAt: null,
    landsBefore: pending.landsBefore,
  }
}

const giftInput = (input: BnbSendInput) => ({ stock: input.stock, usdAmount: formatUnits(input.dollars, DOLLAR_PLACES), note: input.note, expiryDays: input.days })

/**
 * Makes a BNB Chain gift. First, with nothing signed: the browser must keep records, and the wallet must hold the
 * USDT and the BNB for fees (bnbAfford). Then, when the page offers a wallet that can batch, the core's sendGiftBatch
 * runs first so the sender confirms once. When it hands the gift back (plain), its saved key is let go and the core's
 * sendGift runs from the start, with a fresh quote and a fresh key. `onStep` hears each step of whichever path runs,
 * in its order, unchanged except that link-ready carries the /g/bnb link in place of the core's first-form one.
 * Around them: key-pending is saved before `onStep` hears it and before the core may ask for the gift's own call (if
 * the browser will not keep it, the run stops there); link-ready puts the gift on the sent list before `onStep`
 * hears it, and then the run ends: the core is told to return, so it never reaches the steps it keeps after the link.
 * A refusal of the gift's own call marks the saved key stopped, so recoverBnbGift lets it go once the chain
 * confirms it was never used. A batch record is never marked stopped.
 */
export async function runBnbSend(input: BnbSendInput, ports: BnbPorts, onStep: (step: BnbStep) => void): Promise<BnbSendOutcome> {
  if (!ports.store.works()) return stopped('no_storage', 'This browser will not keep the gift key, so Moi will not start a gift here.', NOTHING_SPENT, false)
  if (typeof input.dollars !== 'bigint' || input.dollars <= 0n) return stopped('bad_input', 'A gift must be at least 1 US dollar.', NOTHING_SPENT, false)
  let sender: Address
  try {
    sender = getAddress(ports.signer.address)
  } catch {
    return stopped('bad_input', 'This page is missing a connected wallet, so nothing was sent.', NOTHING_SPENT, false)
  }
  let answer: BnbAffordance
  try {
    answer = bnbAfford(await readBnbBalances(ports.reader, sender), usdtForDollars(input.dollars))
  } catch {
    return stopped('chain_unavailable', 'Moi could not read your balances on BNB Chain just now. Try again in a minute.', NOTHING_SPENT, false)
  }
  if (answer !== 'ok') return { kind: 'short', answer }

  const wallet = await batchWalletOf(ports)
  if (wallet !== null) {
    const together = await runBatch(input, ports, wallet, onStep)
    if (together !== 'plain') return together
    onStep({ kind: 'separate-steps' })
  }
  return runPlain(input, ports, onStep)
}

async function batchWalletOf(ports: BnbPorts): Promise<BatchWallet | null> {
  if (ports.batch === undefined) return null
  try {
    return (await ports.batch()) ?? null
  } catch {
    return null
  }
}

// The one-confirmation path. 'plain' means the core handed the gift back with nothing in the making: the batch
// record, if one was saved, is already let go.
async function runBatch(input: BnbSendInput, ports: BnbPorts, wallet: BatchWallet, onStep: (step: BnbStep) => void): Promise<BnbSendOutcome | 'plain'> {
  const flow = sendGiftBatch({ ...coreDeps(ports), wallet }, giftInput(input))
  let making: MakingGift | null = null
  let made: { giftId: bigint; link: string; kept: boolean } | null = null
  // Set once the core says the wallet is about to be asked; before that, no batch can be on its way.
  let asked = false
  try {
    for (;;) {
      const next = await flow.next()
      if (next.done === true) {
        if (next.value.kind !== 'plain') throw new Error('The send ended before its link.')
        if (making !== null) ports.store.drop(making.claimKey)
        return 'plain'
      }
      const step = next.value
      if (step.kind === 'key-pending') {
        making = { ...makingOf(input, step.pending), batch: true }
        if (!ports.store.keep(making)) {
          await flow.return(LEAVE)
          return stopped('no_storage', 'This browser would not save the gift key, so Moi stopped before locking anything.', NOTHING_SPENT, false)
        }
        onStep(step)
      } else if (step.kind === 'quote') {
        onStep({ kind: 'batch-quote' })
      } else if (step.kind === 'link-ready') {
        if (making === null) throw new Error('A link came before its key.')
        const link = bnbLinkOf(step.link, step.giftId, making.claimKey)
        made = { giftId: step.giftId, link, kept: ports.store.finish(making, step.giftId) }
        onStep({ ...step, link })
        await flow.return(LEAVE)
        return { kind: 'sent', ...made }
      } else {
        if (step.kind === 'batch') asked = true
        onStep(step)
      }
    }
  } catch (error) {
    if (made !== null) return { kind: 'sent', ...made }
    const stop = stopOf(error)
    // A stop before the wallet was asked made nothing, so the key goes at once and Your gifts shows no gift on its way.
    if (!asked && making !== null) {
      ports.store.drop(making.claimKey)
      return { kind: 'stopped', stop, keySaved: false }
    }
    // The wallet may have sent the batch even after it said no, so a batch record is never marked stopped.
    if (stop.code === 'batch_unproven' && making !== null) return findBatchGift(making, stop, ports)
    return { kind: 'stopped', stop, keySaved: making !== null }
  }
}

// The wallet was asked and did not say how it ended. The chain is asked for the saved key a few times in a row: a
// gift that landed shows up under it. Anything else stops here with the core's words and the key kept.
async function findBatchGift(making: MakingGift, stop: BnbStop, ports: BnbPorts): Promise<BnbSendOutcome> {
  const sleep = ports.sleep ?? defaultSleep
  let last: BnbRecovery = { kind: 'quiet' }
  for (let attempt = 1; attempt <= FIND_TRIES; attempt += 1) {
    last = await recoverBnbGift(making, ports)
    if (last.kind === 'found') return { kind: 'sent', giftId: last.giftId, link: last.link, kept: last.kept }
    if (attempt < FIND_TRIES) await sleep(FIND_PAUSE_MS)
  }
  return { kind: 'stopped', stop, keySaved: last.kind !== 'gone' }
}

// The separate steps: one wallet confirmation for each.
async function runPlain(input: BnbSendInput, ports: BnbPorts, onStep: (step: BnbStep) => void): Promise<BnbSendOutcome> {
  const flow = sendGift(coreDeps(ports), giftInput(input))
  let making: MakingGift | null = null
  let last: SendStep['kind'] | null = null
  let made: { giftId: bigint; link: string; kept: boolean } | null = null
  try {
    for (;;) {
      const next = await flow.next()
      if (next.done === true) throw new Error('The send ended before its link.')
      const step = next.value
      last = step.kind
      if (step.kind === 'key-pending') {
        making = makingOf(input, step.pending)
        if (!ports.store.keep(making)) {
          await flow.return()
          return stopped('no_storage', 'This browser would not save the gift key, so Moi stopped before locking anything.', 'The stock you bought is in your wallet. The Moi vault may take exactly that amount, and no gift was made.', false)
        }
        onStep(step)
      } else if (step.kind === 'link-ready') {
        if (making === null) throw new Error('A link came before its key.')
        const link = bnbLinkOf(step.link, step.giftId, making.claimKey)
        made = { giftId: step.giftId, link, kept: ports.store.finish(making, step.giftId) }
        onStep({ ...step, link })
        await flow.return()
        return { kind: 'sent', ...made }
      } else {
        onStep(step)
      }
    }
  } catch (error) {
    if (made !== null) return { kind: 'sent', ...made }
    const stop = stopOf(error)
    if (making !== null && last === 'create' && NOTHING_MADE.has(stop.code)) ports.store.stopped(making.claimKey, making.madeAt)
    return { kind: 'stopped', stop, keySaved: making !== null }
  }
}

/**
 * Settles a saved BNB Chain key through the core's recoverPendingGift. A gift made with it goes on the sent list
 * and its saved key is let go ('found'). The key is let go with no gift ('gone') only on the chain's
 * word: never used, and either its run stopped at least STOPPED_WAIT ago or the chain is past the last moment the
 * gift's own call could land. A batch record has no stop time to wait on: it is let go only past that last moment.
 * Otherwise it stays: 'quiet' just after a stop, 'in_flight' while a gift could still land, 'unreadable' when the
 * chain did not answer.
 */
export async function recoverBnbGift(record: MakingGift, ports: Pick<BnbPorts, 'reader' | 'origin' | 'store'>): Promise<BnbRecovery> {
  if (record.chainId !== BNB_CHAIN_ID) return { kind: 'unreadable', message: 'That saved gift is not on BNB Chain.' }
  // A record that names no landing time is held to its expiry, which is later, so it is never let go early.
  const landsBefore = record.landsBefore ?? Number(record.expiry)
  const pending: PendingGift = { senderAddress: record.sender, claimKey: record.claimKey, sealedNote: record.note, createdAt: record.madeAt, landsBefore }
  const reader = ports.reader as unknown as Parameters<typeof recoverPendingGift>[0]['publicClient']
  let found: { giftId: bigint; link: string } | null
  try {
    found = await recoverPendingGift({ publicClient: reader, vault: BNB_VAULT, origin: ports.origin }, pending)
  } catch (error) {
    return { kind: 'unreadable', message: error instanceof SendGiftError ? error.message : UNREADABLE }
  }
  if (found !== null) {
    let link: string
    try {
      link = bnbLinkOf(found.link, found.giftId, record.claimKey)
    } catch {
      return { kind: 'unreadable', message: UNREADABLE }
    }
    return { kind: 'found', giftId: found.giftId, link, kept: ports.store.finish(record, found.giftId) }
  }
  let now: number
  try {
    now = Number((await ports.reader.getBlock({ blockTag: 'latest' })).timestamp)
  } catch {
    return { kind: 'unreadable', message: UNREADABLE }
  }
  // A wallet that said no may still have sent the batch, so for a batch record no stop time or wait lets the key go:
  // only the chain's time past the last moment the gift's call could land does (C58).
  if (record.batch === true) {
    if (now <= landsBefore) return { kind: 'in_flight' }
    ports.store.drop(record.claimKey)
    return { kind: 'gone' }
  }
  if (record.stoppedAt !== null && now - record.stoppedAt < STOPPED_WAIT) return { kind: 'quiet' }
  if (record.stoppedAt !== null || now > landsBefore) {
    ports.store.drop(record.claimKey)
    return { kind: 'gone' }
  }
  return { kind: 'in_flight' }
}
