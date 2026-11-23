'use client'

import type { ReactNode } from 'react'
import { VAULTS } from '@/lib/vaults.ts'
import { useGiftChoice } from './GiftChoice.tsx'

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

/** The questions a sender asks before trusting a link with money. Answers that can change are read, not typed. */
export function Questions() {
  const { feed } = useGiftChoice()
  const live = VAULTS.filter((vault) => vault.live).map((vault) => vault.chain)
  const testing = VAULTS.filter((vault) => !vault.live).map((vault) => vault.chain)
  const byChain = new Map<string, string[]>()
  if (feed.state === 'ready') {
    for (const stock of feed.stocks) byChain.set(stock.chain, [...(byChain.get(stock.chain) ?? []), stock.ticker])
  }

  return (
    <section className="questions" id="questions" aria-labelledby="questions-title">
      <h2 className="questions-title" id="questions-title">
        Questions people ask
      </h2>
      <div className="questions-list">
        <Question ask="Does my friend need a wallet or an app?">
          <p>
            No. They open the link and sign in with an email or Google. A wallet is made for them behind that
            sign-in, and the shares go straight into it.
          </p>
        </Question>
        <Question ask="What does it cost?">
          <p>
            Your friend pays nothing to open a gift: Moi pays the network fee for them. As the sender you pay the
            market price of the shares and the network fee on your own transaction. On BNB Chain there is also a
            5-cent gift wrap fee. On Base, Moi charges no fee.
          </p>
        </Question>
        <Question ask="What if they never open it?">
          <p>
            Nothing is lost. You choose how long the gift waits, from one hour to 90 days. After that the shares
            go back to the wallet that sent them. On Base that happens by itself. On BNB Chain you press one
            button.
          </p>
        </Question>
        <Question ask="Is it a real share?">
          <p>
            It is a token that stands for a share. The tokens are made by third parties, not by Moi, and each
            issuer says it holds the real shares behind its tokens. What rights a token carries is set by its
            issuer, so read their terms before you rely on it.
          </p>
        </Question>
        <Question ask="Who can open a gift?">
          <p>
            Anyone holding the link, outside the countries where these stock tokens are not allowed: the United
            States and a short list of others. Someone who cannot open a gift is told so before anything moves,
            and the gift stays safe for you.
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
              <p>Each list is read from its chain when this page loads, so it is always the current one.</p>
            </>
          ) : feed.state === 'loading' ? (
            <p>Reading the list from the chain.</p>
          ) : (
            <p>The list is read from the chain, and the chain is not answering right now. Try again in a minute.</p>
          )}
        </Question>
        <Question ask="Which chains does Moi work on?">
          <p>
            {live.length > 0 ? `Gifts are live on ${listed(live)}.` : 'No chain is live yet.'}
            {testing.length > 0 ? ` ${listed(testing)} ${testing.length === 1 ? 'is' : 'are'} in testing and ${testing.length === 1 ? 'comes' : 'come'} next.` : ''} Every gift link names
            its chain, so your friend never has to pick one.
          </p>
        </Question>
      </div>
    </section>
  )
}
