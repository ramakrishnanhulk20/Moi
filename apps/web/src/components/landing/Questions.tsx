'use client'

import type { ReactNode } from 'react'
import { BNB_NOT_SOLD_WORDS } from '@/lib/bnbSendWords.ts'
import { VAULTS, type VaultRecord } from '@/lib/vaults.ts'
// By path, not "@/": the older tests that draw these answers stub only the "@/" modules they know.
import { useKeeperWorking } from '../../lib/keeperHealth.ts'
import { useGiftChoice } from './GiftChoice.tsx'

// Base and BNB Chain, the two chains whose keepers the answers below speak for.
const KEEPER_CHAINS = [8453, 56] as const

function Question({ ask, children }: { ask: string; children: ReactNode }) {
  return (
    <details className="question">
      <summary>
        <span>{ask}</span>
        <span className="question-mark" aria-hidden="true" />
      </summary>
      <div className="question-answer">{children}</div>
    </details>
  )
}

function listed(names: readonly string[]): string {
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

const alphabetical = (names: Iterable<string>): string[] => [...new Set(names)].sort((a, b) => a.localeCompare(b, 'en'))

/**
 * What the chains answer says: the chains with a live vault, in alphabetical order, and a testing sentence only for
 * a chain that has a testing vault and no live one. A chain with both is a live chain, and is never named twice.
 */
export function chainsAnswer(vaults: readonly Pick<VaultRecord, 'chain' | 'live'>[]): string {
  const live = alphabetical(vaults.filter((vault) => vault.live).map((vault) => vault.chain))
  const testing = alphabetical(vaults.filter((vault) => !vault.live && !live.includes(vault.chain)).map((vault) => vault.chain))
  const now = live.length > 0 ? `Gifts are live on ${listed(live)}.` : 'No chain is live yet.'
  const next = testing.length > 0 ? ` ${listed(testing)} ${testing.length === 1 ? 'is' : 'are'} in testing and ${testing.length === 1 ? 'comes' : 'come'} next.` : ''
  return `${now}${next} Every gift link names its chain, so your friend never has to pick one.`
}

/** The questions a sender asks before trusting a link with money. Answers that can change are read, not typed. */
export function Questions() {
  const { feed } = useGiftChoice()
  const byChain = new Map<string, string[]>()
  if (feed.state === 'ready') {
    for (const stock of feed.stocks) byChain.set(stock.chain, [...(byChain.get(stock.chain) ?? []), stock.ticker])
  }
  const bnbListed = feed.state === 'ready' && feed.stocks.some((stock) => stock.bnb === true)
  // The answer speaks for a gift on either chain, so it says Moi sends it back only while both keepers work.
  const keeperWorking = useKeeperWorking(KEEPER_CHAINS)

  return (
    <section className="questions" id="questions" aria-labelledby="questions-title">
      <h2 className="questions-title" id="questions-title">
        Questions people ask
      </h2>
      <div className="questions-list">
        <Question ask="Does my friend need a wallet or an app?">
          <p>
            No. They open the link and sign in with an email or Google. A wallet is made for them behind that
            sign-in, and the stock tokens go straight into it.
          </p>
        </Question>
        <Question ask="What does it cost?">
          <p>
            Your friend pays nothing to open a gift: Moi pays the network fee for them. As the sender you pay the
            market price of the shares. On Base your wallet pays a small network fee. If it holds under 0.0002 ETH,
            or cannot send its steps together, Moi sends the purchase and pays the fee instead. On BNB Chain Moi
            pays the purchase fee, and your wallet pays at most a small approval fee for each gift, well under a
            cent. Moi charges no fee on either chain.
          </p>
        </Question>
        <Question ask="What if they never open it?">
          <p>
            Nothing is lost. You choose how long the gift waits, from one day to 90 days.{' '}
            {keeperWorking
              ? 'After that, Moi sends the shares back to the wallet that sent them, on both chains, and you can also bring them back yourself.'
              : 'After that, on both chains, you can bring the shares back to your wallet from Your gifts.'}
          </p>
        </Question>
        <Question ask="Can I take a gift back before it is opened?">
          <p>
            Yes, on both chains. A gift to one friend comes back from Your gifts, and a drop can be closed by the
            wallet that sent it.
          </p>
        </Question>
        <Question ask="Is it a real share?">
          <p>
            No. It is a token that gives economic exposure to a share, not the share itself. The tokens are made by third parties, not by Moi, and each
            issuer says it holds the real shares behind its tokens. What rights a token carries is set by its
            issuer, so read their terms before you rely on it.
          </p>
        </Question>
        <Question ask="Who can open a gift?">
          <p>
            Anyone holding the link, outside the countries where these stock tokens are not allowed: the United
            States and a short list of others. They sign in with an email or Google, and each person can open a
            drop once. Someone who cannot open a gift is told so before anything moves, and the gift stays safe for
            you.
          </p>
        </Question>
        <Question ask="Which stocks can I send?">
          {feed.state === 'ready' ? (
            <>
              {[...byChain].map(([chain, tickers]) => (
                <p key={chain}>
                  On {chain} today: {listed(tickers)}.
                </p>
              ))}
              {bnbListed ? <p>{BNB_NOT_SOLD_WORDS}</p> : null}
              <p>Base&rsquo;s list is read from the chain; BNB Chain&rsquo;s prices come from Binance.</p>
            </>
          ) : feed.state === 'loading' ? (
            <p>Reading the list from the chain.</p>
          ) : (
            <p>The list is read from the chain, and the chain is not answering right now. Try again in a minute.</p>
          )}
        </Question>
        <Question ask="Which chains does Moi work on?">
          <p>{chainsAnswer(VAULTS)}</p>
        </Question>
      </div>
    </section>
  )
}
