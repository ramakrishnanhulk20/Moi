import type { BnbAffordance } from './bnbAfford.ts'
import type { BnbBuyRow } from './bnbBuyRun.ts'
import type { BnbRecovery } from './bnbSendRun.ts'
import { buyRowLabel } from './sendWords.ts'

// The words a gift sent on BNB Chain adds to the send page: the sentences around the purchase engine's own
// messages, and the name of each line of the progress list. It does no I/O, so every line of it is run in the tests.

/** How a person reads the chain's name, as the stock list and the progress lines say it. */
export const BNB_CHAIN_NAME = 'BNB Chain'

/** Shown under "Paying from" when the connected wallet is the Base passkey wallet and a BNB Chain stock is picked. */
export const BNB_BASE_ONLY_WORDS = 'This wallet works on Base only. Use another wallet for BNB Chain.'

export const BNB_PAYS_WORDS = 'You pay in USDT from your own wallet, at the market price of the moment.'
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
