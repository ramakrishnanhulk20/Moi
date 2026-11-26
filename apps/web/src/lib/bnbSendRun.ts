import { recoverPendingGift, sendGift, SendGiftError, wrapGift, type PendingGift, type SendGiftErrorCode, type SendStep, type WrapStep } from '@moi/bnb/client/send'
import type { WalletSigner } from '@moi/bnb/client/x402'
import { parseGiftId, parseLink } from '@moi/bnb/gift'
import { formatUnits, getAddress, type Address, type Hex, type PublicClient } from 'viem'
import { DOLLAR_PLACES, bnbAfford, readBnbBalances, usdtForDollars, type BnbAffordance } from './bnbAfford.ts'
import { BNB_CHAIN_ID, BNB_VAULT, WRAP_PAY_TO, bnbReader } from './bnbChain.ts'
import { bnbGiftLink } from './bnbLink.ts'
import { STOPPED_WAIT } from './sendRecovery.ts'
import { dropMaking, finishMaking, keepMaking, markWrapped, patchMaking, storageWorks, type MakingGift, type SentGift } from './sentGifts.ts'

// A BNB Chain gift from the sender's own wallet. The BNB core's send code builds, checks and orders every call
// and every payment; this file only drives it and keeps the browser's records in step with it. The order is
// fixed by the claim key: it is saved before the wallet is asked to make the gift, the gift goes on the sent list
// before the link is shown, and the wrap is recorded only once Moi's server has settled it.

/** The browser's records, as the run uses them. Each call answers whether the browser kept the change. */
export type BnbStore = Readonly<{
  works: () => boolean
  keep: (making: MakingGift) => boolean
  /** The wallet refused the gift's own call: the key is let go later, once the chain says it was never used. */
  stopped: (claimKey: Hex, at: number) => boolean
  finish: (making: MakingGift, giftId: bigint) => boolean
  wrapped: (giftId: bigint) => boolean
  drop: (claimKey: Hex) => boolean
}>

/** The records in this browser's own storage. */
export const bnbStore: BnbStore = {
  works: storageWorks,
  keep: keepMaking,
  stopped: (claimKey, at) => patchMaking(claimKey, { stoppedAt: at }),
  finish: (making, giftId) => finishMaking(making, giftId, false),
  wrapped: (giftId) => markWrapped(BNB_CHAIN_ID, giftId.toString()),
  drop: dropMaking,
}

/** Everything a run talks to. Tests hand in stand-ins; the page uses bnbPorts. */
export type BnbPorts = Readonly<{
  signer: WalletSigner
  reader: PublicClient
  fetch: typeof fetch
  /** The page's own origin: Moi's API is asked there, and gift links are written for it. */
  origin: string
  /** Milliseconds since the epoch. Times only the wait on a wrap's settlement. */
  now: () => number
  sleep?: (ms: number) => Promise<void>
  store: BnbStore
}>

/** The live ports for a signer, on the page at `origin`. */
export function bnbPorts(signer: WalletSigner, origin: string): BnbPorts {
  return { signer, reader: bnbReader(), fetch: (input, init) => fetch(input, init), origin, now: Date.now, store: bnbStore }
}

/** A gift as the sender set it: `dollars` in millionths of a dollar (USDT at one dollar each), `days` from 1 to 90. */
export type BnbSendInput = Readonly<{ stock: Address; ticker: string; name: string; dollars: bigint; note: string; days: number }>

/** Why a run stopped, in the core's words, and what the sender holds at that moment. */
export type BnbStop = Readonly<{ code: SendGiftErrorCode | 'no_storage'; message: string; stillHeld: string }>

/** How a wrap ended. `marked` is false when it was paid but the browser would not record it. */
export type BnbWrapOutcome = Readonly<{ kind: 'wrapped'; txHash: Hex; marked: boolean }> | Readonly<{ kind: 'unwrapped'; stop: BnbStop }>

/**
 * How a run ended. 'short': the wallet cannot pay for the whole gift, so nothing was asked of it. 'stopped': no
 * link exists; `keySaved` says a key is saved that recoverBnbGift may still turn into a gift. 'sent': the gift is
 * made and `link` is its only link; `kept` is false when the sent list would not take it, and then the link must
 * be copied now. Nothing is thrown.
 */
export type BnbSendOutcome =
  | Readonly<{ kind: 'short'; answer: Exclude<BnbAffordance, 'ok'> }>
  | Readonly<{ kind: 'stopped'; stop: BnbStop; keySaved: boolean }>
  | Readonly<{ kind: 'sent'; giftId: bigint; link: string; kept: boolean; wrap: BnbWrapOutcome }>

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
    payTo: WRAP_PAY_TO,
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

/**
 * Makes a BNB Chain gift. First, with nothing signed: the browser must keep records, and the wallet must hold the
 * USDT, a 5-cent wrap and the BNB for fees (bnbAfford). Then the core's sendGift runs, and `onStep` hears each of
 * its steps in its order, unchanged except that link-ready and done carry the /g/bnb link in place of the core's
 * first-form one. Around them: key-pending is saved before `onStep` hears it and before the core may ask for the
 * gift's own call (if the browser will not keep it, the run stops there); link-ready puts the gift on the sent list
 * as unwrapped before `onStep` hears it; done marks it wrapped. A refusal of the gift's own call marks the saved
 * key stopped, so recoverBnbGift lets it go once the chain confirms it was never used.
 */
export async function runBnbSend(input: BnbSendInput, ports: BnbPorts, onStep: (step: SendStep) => void): Promise<BnbSendOutcome> {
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

  const flow = sendGift(coreDeps(ports), { stock: input.stock, usdAmount: formatUnits(input.dollars, DOLLAR_PLACES), note: input.note, expiryDays: input.days })
  let making: MakingGift | null = null
  let last: SendStep['kind'] | null = null
  let made: { giftId: bigint; link: string; kept: boolean } | null = null
  try {
    for (;;) {
      const next = await flow.next()
      if (next.done === true) throw new Error('The send ended without its last step.')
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
      } else if (step.kind === 'done') {
        if (made === null) throw new Error('The send ended before its link.')
        const marked = ports.store.wrapped(made.giftId)
        onStep({ ...step, link: made.link })
        return { kind: 'sent', ...made, wrap: { kind: 'wrapped', txHash: step.wrapTxHash, marked } }
      } else {
        onStep(step)
      }
    }
  } catch (error) {
    const stop = stopOf(error)
    if (made !== null) return { kind: 'sent', ...made, wrap: { kind: 'unwrapped', stop } }
    if (making !== null && last === 'create' && NOTHING_MADE.has(stop.code)) ports.store.stopped(making.claimKey, making.madeAt)
    return { kind: 'stopped', stop, keySaved: making !== null }
  }
}

/**
 * Pays the wrap of a BNB Chain gift on the sent list, for a run that stopped after its link or a gift found by
 * its key. `onStep` hears the core's wrapGift steps unchanged. The record is marked wrapped only once Moi's server
 * answers with the settlement; a gift already wrapped answers at once and is charged nothing.
 */
export async function finishBnbWrap(record: SentGift, ports: BnbPorts, onStep: (step: WrapStep) => void): Promise<BnbWrapOutcome> {
  let giftId: bigint
  try {
    if (record.chainId !== BNB_CHAIN_ID) throw new RangeError('Not a BNB Chain gift.')
    giftId = parseGiftId(record.giftId)
  } catch {
    return { kind: 'unwrapped', stop: { code: 'bad_input', message: 'That is not a BNB Chain gift this page can wrap.', stillHeld: 'Nothing was paid.' } }
  }
  const flow = wrapGift(coreDeps(ports), giftId)
  try {
    for (;;) {
      const next = await flow.next()
      if (next.done === true) return { kind: 'wrapped', txHash: next.value, marked: ports.store.wrapped(giftId) }
      onStep(next.value)
    }
  } catch (error) {
    return { kind: 'unwrapped', stop: stopOf(error) }
  }
}

/**
 * Settles a saved BNB Chain key through the core's recoverPendingGift. A gift made with it goes on the sent list
 * as unwrapped and its saved key is let go ('found'). The key is let go with no gift ('gone') only on the chain's
 * word: never used, and either its run stopped at least STOPPED_WAIT ago or the chain is past the last moment the
 * gift's own call could land. Otherwise it stays: 'quiet' just after a stop, 'in_flight' while a gift could still
 * land, 'unreadable' when the chain did not answer.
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
  if (record.stoppedAt !== null && now - record.stoppedAt < STOPPED_WAIT) return { kind: 'quiet' }
  if (record.stoppedAt !== null || now > landsBefore) {
    ports.store.drop(record.claimKey)
    return { kind: 'gone' }
  }
  return { kind: 'in_flight' }
}
