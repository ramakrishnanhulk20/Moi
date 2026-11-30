import type { Hex } from 'viem'
import type { AskAmount } from './approvalAsk.ts'
import type { BnbAffordance } from './bnbAfford.ts'
import type { BnbBuyRow } from './bnbBuyRun.ts'
import type { BnbRecovery, BnbStep, BnbStop } from './bnbSendRun.ts'
import type { RowState } from './sendRun.ts'
import type { TermsProblem } from './sendTerms.ts'
import { TERMS_WORDS, buyRowLabel } from './sendWords.ts'

// The words and the progress list of a gift sent on BNB Chain. The BNB core answers in fixed codes and sentences
// of its own; this file holds the sentences the send page adds around them, and the list of steps a sender
// watches. It does no I/O, so every line of it is run in the tests.

/** What to tell a sender whose amount is not right yet. Only the limit differs from Base: BNB Chain has no drops. */
export const BNB_TERMS_WORDS: Readonly<Record<TermsProblem, string>> = { ...TERMS_WORDS, over_friend_limit: 'You can pay up to $100 for a gift on BNB Chain.' }

/** How a person reads the chain's name, as the stock list and the progress lines say it. */
export const BNB_CHAIN_NAME = 'BNB Chain'

/** The line under the wait choices for a BNB Chain gift: there the sender takes the shares back, nothing returns them. */
export const BNB_WAIT_WORDS = Object.freeze({ before: 'If nobody opens the gift in that time, you can take the shares back from ', link: 'Your gifts', after: '.' })

/** Shown under "Paying from" when the connected wallet is the Base passkey wallet and a BNB Chain stock is picked. */
export const BNB_BASE_ONLY_WORDS = 'This wallet works on Base only. Use another wallet for BNB Chain.'

export const BNB_PAYS_WORDS = 'You pay in USDT from your own wallet, at the market price of the moment.'
export const BNB_NO_GROUP_WORDS = 'Group gifts, called drops, are on Base only for now.'
export const BNB_NO_PRICE_WORDS = 'No price right now'
export const BNB_WALLET_WORDS = 'The wallet that pays. It needs USDT on BNB Chain for the gift and a little BNB for the network fee.'

/** The three lines a newcomer reads. `link` names the word in `text` that is a link. */
export const BNB_GUIDE_LINES: readonly Readonly<{ text: string; link?: Readonly<{ word: string; href: string }> }>[] = Object.freeze([
  { text: 'Get MetaMask from metamask.io. It works on BNB Chain and on Base.', link: { word: 'metamask.io', href: 'https://metamask.io' } },
  { text: 'Buy USDT on an exchange and withdraw it to your MetaMask address on BNB Smart Chain (BEP20). Any other network and the money does not arrive.' },
  { text: 'Add a little BNB, about 0.001, for network fees. Then come back and connect.' },
])

/** What each shortfall of bnbAfford says. */
export const BNB_AFFORD_WORDS: Readonly<Record<Exclude<BnbAffordance, 'ok'>, string>> = {
  short_money: 'This wallet holds less USDT on BNB Chain than the gift. Add USDT on BNB Chain and check again.',
  short_gas: 'This wallet needs a little BNB for the network fee, about 0.0005 BNB.',
}

/** What to say when the balances could not be read. Nothing has been asked of the wallet. */
export const BNB_NO_BALANCES_WORDS = 'Moi could not read your balances on BNB Chain just now. Try again in a minute.'

/**
 * Said above the progress list from the moment a gift is sent as one batch. A wallet that upgrades its account does
 * so by its own prompt, and Moi never asks for it.
 */
export const BNB_UPGRADE_WORDS = 'Your wallet may first ask to upgrade this account to a smart account, so it can do the whole gift in one step. That request comes from your wallet, not from Moi.'

/** The button on a checked BNB Chain gift. It starts the run. */
export const BNB_SEND_WORDS = 'Send it'

/** The line shown while a BNB Chain gift is priced and the wallet's USDT is read. Neither asks the wallet for anything. */
export const BNB_CHECKING_WORDS = 'Moi is getting the price for this gift and checking your wallet holds enough USDT. Nothing is spent by checking.'

/** The sender's own words for the dollars they pay, in the checked gift and the preview: `$25 in USDT`. */
export const usdtText = (dollars: string): string => `${dollars} in USDT`

/** Said before Send on BNB Chain: what a wallet that cannot pay in one step is asked first, and what it costs. */
export const BNB_PERMIT2_WORDS =
  'If your wallet cannot pay in one step, it first asks you to let Permit2, a payment contract many apps use, spend exactly this gift\'s USDT. That costs a little BNB. Then the payment is a free signature, and Moi sends the purchase for you.'

/** Said under the BNB Chain stock list, for the two stocks the list leaves out. */
export const BNB_NOT_SOLD_WORDS = 'SPYB and QQQB are not on this list yet: Moi buys a stock only when it has a second price to check Binance against.'

/**
 * What each line of a purchase into BNB Chain's version 3 vault is called. The lines both chains share read as on
 * Base, from buyRowLabel.
 */
export function bnbBuyRowLabel(id: BnbBuyRow, naming: Readonly<{ name: string; dollars: string }>): string {
  switch (id) {
    case 'allow_permit2':
      return `Let Permit2 spend exactly ${naming.dollars} of USDT`
    case 'prove':
    case 'price':
    case 'relay':
    case 'read':
      return buyRowLabel(id, naming.name, naming.dollars)
    case 'together':
    case 'buy':
      return `Buy ${naming.name} and seal the gift`
    case 'sign_payment':
      return `Sign the ${naming.dollars} USDT payment (free)`
    case 'allow_vault':
      return `Allow ${naming.dollars} of USDT for the purchase`
  }
}

/**
 * What each line of the progress list is called, and in which order the steps of a BNB Chain gift come. 'together' and
 * 'read' are the two lines of a gift the wallet sends as one batch.
 */
export type BnbRowId = 'quote' | 'approve-usdt' | 'swap' | 'approve-vault' | 'create' | 'together' | 'read'

/**
 * One line of the list. `allow` is the exact amount an approval line asks the wallet to allow, for the sender to
 * copy; it is null on every other line.
 */
export type BnbRow = Readonly<{ id: BnbRowId; state: RowState; hash: Hex | null; allow: AskAmount | null }>

/** The list as the page draws it, and the line that is being worked on. */
export type BnbSheet = Readonly<{ rows: readonly BnbRow[]; current: BnbRowId | null }>

/** What a line says about the gift it belongs to: the stock's name and the dollars spent, as the page shows them. */
export type BnbNaming = Readonly<{ name: string; dollars: string }>

/** The label of a line. */
export function bnbRowLabel(row: Pick<BnbRow, 'id'>, naming: BnbNaming): string {
  switch (row.id) {
    case 'quote':
      return 'Pricing the gift'
    case 'approve-usdt':
      return `Let the swap use ${naming.dollars} of USDT`
    case 'swap':
      return `Buy ${naming.name}`
    case 'approve-vault':
      return 'Let the vault take the shares'
    case 'create':
      return 'Lock the gift in the vault'
    case 'together':
      return `Buy ${naming.name} and lock the gift`
    case 'read':
      return 'Read the gift back and make its link'
  }
}

const row = (id: BnbRowId, state: RowState = 'waiting'): BnbRow => ({ id, state, hash: null, allow: null })

/**
 * The list before anything has happened. The four lines that every gift needs are there, waiting. The USDT approval
 * is added when the core reaches it, because the core decides then whether the wallet has to allow the swap.
 */
export function newBnbSheet(): BnbSheet {
  return { rows: [row('quote'), row('swap'), row('approve-vault'), row('create')], current: null }
}

/** The list of a gift sent as one batch: the price, the one wallet confirmation, and Moi reading the gift back. */
export function newBnbBatchSheet(): BnbSheet {
  return { rows: [row('quote'), row('together'), row('read')], current: null }
}

// Puts a line in the list at its place: updated where it is, or added before `before`, or at the end.
function put(rows: readonly BnbRow[], next: BnbRow, before?: BnbRowId): readonly BnbRow[] {
  const at = rows.findIndex((entry) => entry.id === next.id)
  if (at >= 0) return rows.map((entry, index) => (index === at ? { ...entry, state: next.state, allow: next.allow ?? entry.allow } : entry))
  const stop = before === undefined ? -1 : rows.findIndex((entry) => entry.id === before)
  return stop < 0 ? [...rows, next] : [...rows.slice(0, stop), next, ...rows.slice(stop)]
}

/**
 * The list after the core yields a step. The core yields a step as it asks for the thing, so the line that was
 * being worked on is over: it is done. Lines go from waiting to in_wallet (the wallet is asked). A key-pending or
 * link-ready step draws no line of its own. A run stops at link-ready, so the core's wrap steps are never reached;
 * they are still part of its step type, and they leave the list as it was. The batch path's own pricing step turns
 * the list into the batch list; its batch step puts the one wallet line in the wallet; batch-sent puts that line on
 * its way to the chain; and a run that goes on in separate steps starts the plain list again.
 */
export function applyBnbStep(sheet: BnbSheet, step: BnbStep): BnbSheet {
  const earlier = sheet.rows.map((entry) => (entry.id === sheet.current && entry.state !== 'failed' ? { ...entry, state: 'done' as const } : entry))
  const allow = step.kind === 'approve-usdt' || step.kind === 'approve-vault' ? step.allow : null
  const at = (id: BnbRowId, state: RowState, before?: BnbRowId): BnbSheet => ({ rows: put(earlier, { ...row(id, state), allow }, before), current: id })
  switch (step.kind) {
    case 'quote':
      return at('quote', 'working')
    case 'approve-usdt':
      return at('approve-usdt', 'in_wallet', 'swap')
    case 'swap':
    case 'approve-vault':
    case 'create':
      return at(step.kind, 'in_wallet')
    case 'approve-permit2':
    case 'wrap':
      return sheet
    case 'batch-quote':
      return { rows: newBnbBatchSheet().rows.map((entry) => (entry.id === 'quote' ? { ...entry, state: 'working' as const } : entry)), current: 'quote' }
    case 'batch': {
      const fresh = newBnbBatchSheet().rows
      return { rows: fresh.map((entry) => (entry.id === 'quote' ? { ...entry, state: 'done' as const } : entry.id === 'together' ? { ...entry, state: 'in_wallet' as const } : entry)), current: 'together' }
    }
    case 'batch-sent':
      return { ...sheet, rows: sheet.rows.map((entry) => (entry.id === 'together' ? { ...entry, state: 'confirming' as const } : entry)) }
    case 'separate-steps':
      return newBnbSheet()
    case 'key-pending':
    case 'link-ready':
    case 'done':
      return { rows: earlier, current: null }
  }
}

/** The list once the wallet has sent the transaction of the line being worked on: now it is on its way to the chain. */
export function markBnbSent(sheet: BnbSheet, hash: Hex): BnbSheet {
  return { ...sheet, rows: sheet.rows.map((entry) => (entry.id === sheet.current ? { ...entry, state: 'confirming', hash } : entry)) }
}

/** The list once a run has stopped: the line being worked on, or the next one waiting, is the one that failed. */
export function failBnbSheet(sheet: BnbSheet): BnbSheet {
  const target = sheet.current ?? sheet.rows.find((entry) => entry.state === 'waiting')?.id ?? null
  return { ...sheet, rows: sheet.rows.map((entry) => (entry.id === target ? { ...entry, state: 'failed' } : entry)) }
}

/** What the sender is told once a run has stopped without a link. */
export const BNB_NOTHING_LOST = 'Nothing was lost: what you bought is still in your wallet.'

/**
 * True when the core says the stock was bought and is in the sender's wallet. `stillHeld` is a sentence, not a
 * flag: after the purchase the core's sentence always says "the ... you bought is in your wallet", and before it
 * never does.
 */
export function boughtStockHeld(stop: Pick<BnbStop, 'stillHeld'>): boolean {
  return /\byou bought\b/.test(stop.stillHeld)
}

/** The two lines of a stopped run: why, in the core's words, and what the sender still holds when that is stock. */
export function bnbStopWords(stop: BnbStop): Readonly<{ happened: string; holding: string }> {
  return { happened: stop.message, holding: boughtStockHeld(stop) ? BNB_NOTHING_LOST : '' }
}

/** The card's line about what the gift holds and when it can be taken back. It never says the gift comes back by itself. */
export function bnbHoldsWords(holds: string, until: string): Readonly<{ before: string; link: string; after: string }> {
  return { before: `It holds ${holds}. If nobody opens it by ${until}, you can take it back from `, link: 'Your gifts', after: '.' }
}

/**
 * What each answer of a saved key's recovery says, for the ones that are not a found gift. They follow the engine's
 * own meaning (bnbSendRun.ts): quiet is a run that stopped moments ago, gone is a key the chain says was never used
 * and can no longer be, in_flight is a gift that could still land, unreadable is a chain that did not answer.
 */
export const BNB_RECOVERY_WORDS: Readonly<Record<Exclude<BnbRecovery['kind'], 'found'>, string>> = {
  in_flight: 'Still on its way. Look again in a minute.',
  quiet: 'No gift was made yet. Look again in a few minutes.',
  gone: 'No gift was made with this key, and none can be now. Anything you bought is still in your wallet.',
  unreadable: 'The chain did not answer. Look again in a minute.',
}
