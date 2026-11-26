import type { SendStep } from '@moi/bnb/client/send'
import type { Hex } from 'viem'
import type { AskAmount } from './approvalAsk.ts'
import type { BnbAffordance } from './bnbAfford.ts'
import type { BnbRecovery, BnbStop } from './bnbSendRun.ts'
import type { RowState } from './sendRun.ts'
import type { TermsProblem } from './sendTerms.ts'
import { TERMS_WORDS } from './sendWords.ts'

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
export const BNB_NO_GROUP_WORDS = 'Drops are on Base only for now.'
export const BNB_NO_PRICE_WORDS = 'No price right now'
export const BNB_WALLET_WORDS = 'The wallet that pays. It needs USDT on BNB Chain, 5 cents more for the gift wrap, and a little BNB for the network fee.'

/** The extra row on the preview and on the checked gift: Moi's 5 cents, which the sender pays on BNB Chain. */
export const BNB_WRAP_ROW = Object.freeze({ label: 'Gift wrap', value: '5 cents, paid by you' })

/** The three lines a newcomer reads. `link` names the word in `text` that is a link. */
export const BNB_GUIDE_LINES: readonly Readonly<{ text: string; link?: Readonly<{ word: string; href: string }> }>[] = Object.freeze([
  { text: 'Get MetaMask from metamask.io. It works on BNB Chain and on Base.', link: { word: 'metamask.io', href: 'https://metamask.io' } },
  { text: 'Buy USDT on an exchange and withdraw it to your MetaMask address on BNB Smart Chain (BEP20). Any other network and the money does not arrive.' },
  { text: 'Add a little BNB, about 0.001, for network fees. Then come back and connect.' },
])

/** What each shortfall of bnbAfford says. */
export const BNB_AFFORD_WORDS: Readonly<Record<Exclude<BnbAffordance, 'ok'>, string>> = {
  short_money: 'This wallet holds less USDT on BNB Chain than the gift. Add USDT on BNB Chain and check again.',
  short_wrap: 'After the gift, this wallet needs 5 cents more for the gift wrap, in USDT, USDC, U or USD1 on BNB Chain.',
  short_gas: 'This wallet needs a little BNB for the network fee, about 0.0005 BNB.',
}

/** What to say when the balances could not be read. Nothing has been asked of the wallet. */
export const BNB_NO_BALANCES_WORDS = 'Moi could not read your balances on BNB Chain just now. Try again in a minute.'

/** The button on a checked BNB Chain gift. It starts the run. */
export const BNB_SEND_WORDS = 'Send it'

/** The sender's own words for the dollars they pay, in the checked gift and the preview: `$25 in USDT`. */
export const usdtText = (dollars: string): string => `${dollars} in USDT`

/** What each line of the progress list is called, and in which order the steps of a BNB Chain gift come. */
export type BnbRowId = 'quote' | 'approve-usdt' | 'swap' | 'approve-vault' | 'create' | 'wrap' | 'approve-permit2'

/**
 * One line of the list. `coin` is the coin the 5 cents is paid in, known once the wrap's step is heard. `allow` is the
 * exact amount an approval line asks the wallet to allow, for the sender to copy; it is null on every other line.
 */
export type BnbRow = Readonly<{ id: BnbRowId; state: RowState; hash: Hex | null; coin: string | null; allow: AskAmount | null }>

/** The list as the page draws it, and the line that is being worked on. */
export type BnbSheet = Readonly<{ rows: readonly BnbRow[]; current: BnbRowId | null; coin: string | null }>

/** What a line says about the gift it belongs to: the stock's name and the dollars spent, as the page shows them. */
export type BnbNaming = Readonly<{ name: string; dollars: string }>

/** The label of a line. The wrap lines name the coin the 5 cents is paid in. */
export function bnbRowLabel(row: Pick<BnbRow, 'id' | 'coin'>, naming: BnbNaming): string {
  const coin = row.coin ?? 'a coin Moi takes'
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
    case 'wrap':
      return `Gift wrap, 5 cents in ${coin}`
    case 'approve-permit2':
      return `Let the gift wrap take 5 cents of ${coin}`
  }
}

const row = (id: BnbRowId, state: RowState = 'waiting'): BnbRow => ({ id, state, hash: null, coin: null, allow: null })

/**
 * The list before anything has happened. The three lines that every gift needs are there, waiting. The lines that
 * only some gifts need (the USDT approval, and the gift wrap with its coin) are added when the core reaches them,
 * because the core decides then whether they are needed and which coin pays.
 */
export function newBnbSheet(): BnbSheet {
  return { rows: [row('quote'), row('swap'), row('approve-vault'), row('create')], current: null, coin: null }
}

// Puts a line in the list at its place: updated where it is, or added before `before`, or at the end.
function put(rows: readonly BnbRow[], next: BnbRow, before?: BnbRowId): readonly BnbRow[] {
  const at = rows.findIndex((entry) => entry.id === next.id)
  if (at >= 0) return rows.map((entry, index) => (index === at ? { ...entry, state: next.state, coin: next.coin ?? entry.coin, allow: next.allow ?? entry.allow } : entry))
  const stop = before === undefined ? -1 : rows.findIndex((entry) => entry.id === before)
  return stop < 0 ? [...rows, next] : [...rows.slice(0, stop), next, ...rows.slice(stop)]
}

/**
 * The list after the core yields a step. The core yields a step as it asks for the thing, so the line that was
 * being worked on is over: it is done. Lines go from waiting to in_wallet (the wallet is asked) and, for the
 * 5 cents, on to confirming while Binance settles it. The one exception is a wrap that has to wait for its
 * Permit2 approval first: it goes back to waiting while that approval is asked. A key-pending or link-ready step
 * draws no line of its own.
 */
export function applyBnbStep(sheet: BnbSheet, step: SendStep): BnbSheet {
  const waitsForApproval = step.kind === 'approve-permit2' && sheet.current === 'wrap'
  const earlier = sheet.rows.map((entry) => (entry.id === sheet.current && entry.state !== 'failed' ? { ...entry, state: waitsForApproval ? ('waiting' as const) : ('done' as const) } : entry))
  const coin = step.kind === 'wrap' ? step.fee.symbol : sheet.coin
  const allow = step.kind === 'approve-usdt' || step.kind === 'approve-vault' || step.kind === 'approve-permit2' ? step.allow : null
  const at = (id: BnbRowId, state: RowState, before?: BnbRowId): BnbSheet => ({ rows: put(earlier, { ...row(id, state), coin: id === 'wrap' || id === 'approve-permit2' ? coin : null, allow }, before), current: id, coin })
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
      return at('approve-permit2', 'in_wallet', 'wrap')
    case 'wrap':
      return at('wrap', step.stage === 'pay' ? 'in_wallet' : 'confirming')
    case 'key-pending':
    case 'link-ready':
    case 'done':
      return { rows: earlier, current: null, coin }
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

/** What a wrap's own step looks like to a sender: the wallet is asked, or Binance is settling the fee. */
export function wrapStepState(step: Extract<SendStep, { kind: 'wrap' | 'approve-permit2' }>): RowState {
  return step.kind === 'wrap' && step.stage === 'settling' ? 'confirming' : 'in_wallet'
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

export const BNB_WRAP_FAILED_WORDS = 'Your link is saved, but the gift wrap did not go through yet. Your friend can open the gift once it is wrapped.'
export const BNB_TRY_WRAP_WORDS = 'Try the wrap again'
export const BNB_FINISH_WRAP_WORDS = 'Finish the gift wrap'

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
