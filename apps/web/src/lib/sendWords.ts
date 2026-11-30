import type { BuyRowId } from './buyRun.ts'
import type { RefusalWords } from './claimWords.ts'
import type { Holding, RowId, RowState, SendStopped, StopReason } from './sendRun.ts'
import type { TermsProblem } from './sendTerms.ts'

// The words a sender reads when the server will not prepare a gift, when the form itself is not right yet, or
// when a gift stops partway through being made. The server and the vault answer in fixed codes, and this is
// the only place they become sentences.

const later = 'Nothing was spent. Wait a minute and try again.'

const SEND_WORDS: Readonly<Record<string, RefusalWords>> = {
  bad_request: { text: 'Something on this page did not read correctly. Reload it and set the gift up again.', again: false },
  blocked_place: { text: 'These stock tokens cannot be sent from the country you are in.', again: false },
  declaration_required: { text: 'Tick the declaration first.', again: true },
  gate_token_not_listed: { text: 'This drop is set up in a way Moi does not accept.', again: false },
  bad_key_proof: { text: 'The gift could not be sealed to this wallet. Reload the page and try again.', again: false },
  rate_limited: { text: `Too many tries in a short time. ${later}`, again: true },
  token_under_review: { text: 'This stock is on hold while Moi reviews a change its issuer made. Pick another stock, or try again later.', again: false },
  pricing_hold: { text: 'This stock cannot be priced reliably right now, so gifts in it are on hold. Pick another stock, or try again later.', again: false },
  store_unavailable: { text: `Moi could not reach its records just now. ${later}`, again: true },
  price_unavailable: { text: `There is no fresh price for this stock right now. ${later}`, again: true },
  pool_unfair: { text: 'The market for this stock is far from its real price right now, so buying it would cost you too much. Try again later.', again: true },
  bad_amount: { text: 'That amount cannot be bought as it is. Try a slightly different amount.', again: false },
  too_little_each: { text: 'Each person needs at least $1.', again: false },
  too_close_to_cap: { text: 'This gift is right at the most Moi allows, and a small price move would push it over. Lower the amount a little.', again: false },
  simulation_failed: { text: 'Moi tried the purchase out and it did not go through, so nothing was sent to your wallet. Check that this wallet holds enough USDC on this chain.', again: true },
  upstream_error: { text: `The chain did not answer. ${later}`, again: true },
  vault_not_deployed: { text: 'Sending on this chain is not open yet. Everything else about this gift checked out: the stock, the price and the amount.', again: false },
  server_error: { text: `Moi's server is not ready. ${later}`, again: true },
}

const QUOTE_WORDS: Readonly<Record<string, RefusalWords>> = {
  stock_unverified: { text: 'Moi could not confirm this is the real stock token, so it will not buy it.', again: false },
  bad_amount: SEND_WORDS.bad_amount as RefusalWords,
  impact_too_high: { text: 'This much would move the price of the stock against you. Send a smaller amount.', again: false },
  partial_fill: { text: 'The market cannot fill this whole amount right now. Send a smaller amount.', again: false },
  zero_recipient: SEND_WORDS.bad_request as RefusalWords,
  recipient_not_buyer: SEND_WORDS.bad_request as RefusalWords,
  token_refuses: { text: 'The stock token itself will not allow this wallet to hold it. Its issuer has blocked the wallet.', again: false },
  multiplier_change: { text: 'This stock is in the middle of a split or a dividend, so gifts in it are on hold for a short while.', again: true },
  simulation_failed: SEND_WORDS.simulation_failed as RefusalWords,
  upstream_error: SEND_WORDS.upstream_error as RefusalWords,
}

const UNKNOWN: RefusalWords = { text: `Moi could not prepare this gift just now. ${later}`, again: true }

/** The words for a refusal from the send route. A code this page was never taught gets a plain "try again". */
export function sendRefusal(code: string): RefusalWords {
  const [head = '', tail] = code.split(':')
  if (tail !== undefined) return (head === 'quote_refused' ? QUOTE_WORDS[tail] : undefined) ?? UNKNOWN
  return SEND_WORDS[head] ?? UNKNOWN
}

/** True when `code` has words of its own, rather than the fallback. The tests use it. */
export function knowsSendCode(code: string): boolean {
  return sendRefusal(code) !== UNKNOWN
}

/** What to tell a sender whose amount or head count is not right yet. */
export const TERMS_WORDS: Readonly<Record<TermsProblem, string>> = {
  no_amount: 'Type an amount in dollars, like 25 or 25.50.',
  too_little: 'The least a gift can be is $1.',
  over_friend_limit: 'You can pay up to $100 for a gift to one friend.',
  over_drop_limit: 'You can pay up to $1,000 for a drop in all.',
  too_little_each: 'Each person needs at least $1. Raise the amount or send to fewer people.',
  bad_people: 'A drop is for 2 to 500 people.',
}

/** What the note box says while its text is more than the vault takes for this kind of gift. */
export const NOTE_TOO_LONG = 'This note is too long. Letters such as Tamil, accented letters and emoji take more room than plain ones, so shorten it a little.'

/** What the page says when the note holds characters the sealing refuses. */
export const NOTE_UNSTORABLE = 'The note has characters that cannot be stored. Remove any unusual symbols.'

/** Shown while a Base gift is priced and the wallet's USDC is read. Neither asks the wallet for anything. */
export const BASE_CHECKING_WORDS = 'Moi is getting the price for this gift and checking your wallet holds enough USDC. Nothing is spent by checking.'

/** Shown when the connected wallet holds less USDC on Base than the gift costs. */
export const BASE_SHORT_WORDS = 'This wallet holds less USDC on Base than the gift. Add USDC on Base and check again.'

/** Shown when the wallet's USDC on Base could not be read. Nothing has been asked of the wallet. */
export const BASE_NO_BALANCE_WORDS = 'Moi could not read your USDC on Base just now. Try again in a minute.'

/** Shown while the registry names no vault on Base that takes new gifts. */
export const BASE_NOT_OPEN_WORDS = 'Sending on Base is not open right now.'

/** What the page says when the chain would not count the shares a gift holds. Nothing has been spent. */
export const NO_COUNT: RefusalWords = { text: 'The chain did not answer, so the shares in this gift could not be counted. Nothing was spent. Try again in a minute.', again: true }

/**
 * What the wait choices say when none of them ends by the vault's service end, the last second it takes as an
 * expiry (Unix seconds), shown as that day in UTC. With no service end known, no wait is offered either.
 */
export function noNewGiftsWords(serviceEnd: number | null): string {
  if (serviceEnd === null || !Number.isSafeInteger(serviceEnd)) return 'This vault is not taking new gifts right now.'
  const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(serviceEnd * 1000))
  return `This vault takes no new gifts after ${day}.`
}

/** What the page says when the server's calls do not match the gift the sender set up. Nothing is signed then. */
export const MISMATCH: RefusalWords = {
  text: "Moi's answer did not match the gift you set up, so this page will not ask your wallet to sign it. Nothing was spent. Reload the page and try again.",
  again: false,
}

/** What each line of the progress list is called. `name` is the stock, `dollars` what is being spent. */
export function rowLabel(id: RowId, name: string, dollars: string): string {
  switch (id) {
    case 'together':
      return `Buy ${name} and seal the gift`
    case 'allow_usdc':
      return `Allow ${dollars} of USDC for the purchase`
    case 'buy':
      return `Buy ${name}`
    case 'recheck':
      return 'Price the gift again'
    case 'allow_stock':
      return 'Let the vault hold the stock'
    case 'seal':
      return 'Seal the gift'
    case 'read':
      return 'Read the gift back and make its link'
  }
}

/**
 * What each line of a purchase into the version 3 vault on Base is called. `name` is the stock, `dollars` what is
 * being spent, as the page shows it ("$25").
 */
export function buyRowLabel(id: BuyRowId, name: string, dollars: string): string {
  switch (id) {
    case 'prove':
      return 'Prove this wallet is yours (a free signature)'
    case 'price':
      return "Get Moi's price and check it"
    case 'batch':
    case 'buy':
      return `Buy ${name} and seal the gift`
    case 'sign':
      return `Sign the ${dollars} USDC payment (free)`
    case 'relay':
      return 'Moi sends the purchase and pays its fee'
    case 'allow':
      return `Allow ${dollars} of USDC for the purchase`
    case 'read':
      return 'Read the gift back and make its link'
  }
}

/** What a line of the progress list is doing, on the chain named. Nothing is said for a line still waiting its turn. */
export function rowStateText(state: RowState, chain: string): string {
  switch (state) {
    case 'waiting':
      return ''
    case 'working':
      return 'Working'
    case 'in_wallet':
      return 'Confirm in your wallet'
    case 'confirming':
      return `Confirming on ${chain}`
    case 'done':
      return 'Done'
    case 'failed':
      return 'Stopped here'
  }
}

// Why the vault undid the gift's own call, by the name of the vault's error.
const VAULT_WORDS: Readonly<Record<string, string>> = {
  ClaimKeyAlreadyUsed: 'The vault says a gift was already made with this key. Look under your gifts: it may be there.',
  EnforcedPause: 'The vault is paused right now, so no new gift can be made. Gifts already made are not affected.',
  TokenNotListed: 'The vault is not taking gifts in this stock right now.',
  NotAssetB20: 'The vault is not taking gifts in this stock right now.',
  ClaimWindowTooShort: "Too little of the gift's waiting time was left by the time it reached the vault.",
  LifetimeTooLong: "The gift's waiting time no longer fits the vault's limits.",
  ExpiryAfterServiceEnd: "The gift's waiting time runs past the last day the vault takes gifts for.",
  AmountMismatch: 'The stock did not arrive in the vault in the exact amount the gift named, so the vault undid it.',
  TransferFailed: "The stock's own rules stopped it from moving into the vault.",
  SenderNotAllowed: "The stock's own rules do not let this wallet send it.",
  TransfersPaused: "The stock's issuer has paused all movement of it for now.",
  VaultNotAuthorized: "The stock's own rules do not let the vault hold it right now.",
}

/** True when the vault error named has words of its own. The tests use it. */
export function knowsVaultError(name: string): boolean {
  return Object.hasOwn(VAULT_WORDS, name)
}

const RECHECK_WAIT = ['rate_limited', 'store_unavailable', 'upstream_error', 'price_unavailable', 'server_error', 'pool_unfair', 'multiplier_change']
const RECHECK_HOLD = ['token_under_review', 'pricing_hold']
const RECHECK_MOVED = ['too_close_to_cap', 'bad_amount', 'impact_too_high', 'partial_fill']

// Why the server would not price the gift again once the stock is bought. Said differently from a first
// refusal, because here money has been spent.
function recheckWords(code: string): string {
  const [head = '', tail = ''] = code.split(':')
  const part = head === 'quote_refused' ? tail : head
  if (RECHECK_WAIT.includes(part)) return 'Moi could not price the gift again just now. Wait a minute, then finish it.'
  if (RECHECK_HOLD.includes(part)) return 'This stock is on hold right now, so the gift cannot be finished yet. Try again later.'
  if (part === 'blocked_place') return 'These stock tokens cannot be sent from the country you are in.'
  if (RECHECK_MOVED.includes(part)) return "The price has moved since you bought, and the gift no longer fits Moi's limits as it stands. Try again in a few minutes."
  if (part === 'simulation_failed') return 'Moi tried the gift out and it did not go through. Try again in a few minutes.'
  return 'Moi could not price the gift again. Try again in a few minutes.'
}

type PlainReason = Exclude<StopReason, 'reverted' | 'unconfirmed' | 'server_refused' | 'no_fee'>

const REASON_WORDS: Readonly<Record<PlainReason, string>> = {
  no_storage: "This browser would not save the gift's key, so Moi stopped before your wallet was asked for anything. Allow this site to keep data, or use another browser.",
  chain_silent: 'The chain did not answer just now. Wait a minute and try again.',
  wrong_wallet: 'This gift was started from a different wallet. Connect that wallet to finish it.',
  wallet_refused: 'You said no in your wallet.',
  wallet_failed: 'Your wallet could not send that.',
  batch_failed: 'The chain did not go through with it. It was sent as one piece that either all happens or not at all, so your USDC should not have moved. Look at your wallet before trying again.',
  purchase_failed: 'The purchase did not go through. The price may have moved, or its five minutes ran out.',
  lost_touch: 'This page lost touch with Moi before it heard back.',
  bundle_mismatch: "Moi's answer did not match the gift you set up, so this page did not let your wallet sign it.",
  short_stock: 'The price moved after you bought, and the gift as priced now needs a little more stock than your wallet holds. Try again in a few minutes.',
  not_read_back: 'The gift was sent, but this page could not read it back from the chain yet.',
}

function reasonWords(stop: SendStopped, coin: string): string {
  const { reason, holding, code } = stop
  if (reason === 'server_refused') return recheckWords(code ?? '')
  if (reason === 'no_fee') return `This wallet does not hold enough ${coin} to pay the network fee.`
  if (reason === 'reverted') return (holding === 'stock' ? VAULT_WORDS[code ?? ''] : undefined) ?? 'The chain turned that step down.'
  if (reason === 'unconfirmed') {
    if (holding === 'in_flight') return 'Your wallet sent the gift, but the chain has not confirmed it after two minutes.'
    if (holding === 'unsure') return 'Your wallet sent the purchase, but the chain has not confirmed it after two minutes.'
    return 'Your wallet sent that step, but the chain has not confirmed it after two minutes.'
  }
  return REASON_WORDS[reason]
}

function holdingWords(holding: Holding, name: string): string {
  switch (holding) {
    case 'nothing':
      return 'No gift was made, and your USDC is still in your wallet.'
    case 'stock':
      return `The ${name} you bought is in your wallet. No gift has been made yet, and you can finish it from here.`
    case 'in_flight':
      return "The gift's key is saved in this browser. If the gift lands, the send page finds it and puts its link under your gifts."
    case 'unsure':
      return 'Look at your wallet. If the purchase went through, the stock is yours to keep. No gift was made.'
  }
}

/**
 * What to tell a sender whose gift stopped partway: what happened, then what they hold now. `name` is the
 * stock's name and `coin` the coin the chain's fee is paid in. Two reasons state their own holding, so the
 * second sentence is empty for them.
 */
export function stopWords(stop: SendStopped, name: string, coin: string): Readonly<{ happened: string; holding: string }> {
  const ownHolding = stop.reason === 'batch_failed' || stop.reason === 'no_storage'
  return { happened: reasonWords(stop, coin), holding: ownHolding ? '' : holdingWords(stop.holding, name) }
}
