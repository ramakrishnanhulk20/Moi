'use client'

import { DECLARATION_V1 } from '@moi/base/declaration'
import dynamic from 'next/dynamic'
import { useState } from 'react'
import type { CertificateProps } from '@/components/gift/Certificate.tsx'
import { ClaimGift } from '@/components/gift/GiftStage.tsx'
import { VMark } from '@/components/gift/VMark.tsx'
import { GiftChoiceProvider, useGiftChoice } from '@/components/landing/GiftChoice.tsx'
import { sharesForUsdc, usdPrice } from '@/lib/giftFigures.ts'
import { BASE_LIMITS, WAITS, checkTerms, dollarsText, usdcFromDollars } from '@/lib/sendTerms.ts'
import { TERMS_WORDS } from '@/lib/sendWords.ts'
import './send.css'

// The wallet part is a large download, and nobody needs it until the gift itself is set up.
const SendWallet = dynamic(() => import('./SendWallet.tsx').then((module) => module.SendWallet), {
  ssr: false,
  loading: () => (
    <p className="send-status" role="status">
      Getting wallets ready.
    </p>
  ),
})

const QUICK_AMOUNTS = ['10', '25', '50', '100'] as const
const NOTE_MOST = 280

function Form() {
  const { feed, stock, pickStock } = useGiftChoice()
  const [typed, setTyped] = useState('25')
  const [group, setGroup] = useState(false)
  const [peopleTyped, setPeopleTyped] = useState('10')
  const [note, setNote] = useState('')
  const [wait, setWait] = useState<number>(WAITS[1].seconds)
  const [agreed, setAgreed] = useState(false)

  const people = group ? Number(peopleTyped) : 1
  const terms = checkTerms(usdcFromDollars(typed), group && !/^[1-9][0-9]{0,2}$/.test(peopleTyped) ? 0 : people)
  const termsOk = terms.ok && !(group && people < 2)
  const priced = stock !== undefined && stock.priceUsd8 !== null
  const shares = terms.ok && priced ? sharesForUsdc(terms.each, stock.priceUsd8) : null

  const certificate: CertificateProps =
    stock === undefined
      ? { figure: { state: feed.state === 'loading' ? 'loading' : 'error' }, holding: 'TOKENIZED SHARES OF A COMPANY YOU PICK', worth: null, heldOn: 'A PUBLIC CHAIN' }
      : {
          figure: shares === null ? { state: 'error' } : { state: 'ready', text: shares },
          holding: `TOKENIZED SHARES OF ${stock.name.toUpperCase()}`,
          worth: terms.ok ? `WORTH ${dollarsText(terms.each)} TODAY` : null,
          heldOn: stock.chain.toUpperCase(),
        }

  return (
    <div className="send">
      <div className="send-form">
        <p className="send-kicker">
          <VMark width={14} />
          Send a stock
        </p>
        <h1 className="send-title">What are you giving?</h1>

        <section className="send-part" aria-labelledby="send-stock">
          <h2 className="send-label" id="send-stock">
            <span>1</span> The stock
          </h2>
          {feed.state === 'ready' ? (
            <fieldset className="send-stocks">
              <legend className="sr-only">Stock</legend>
              {feed.stocks.map((entry) => (
                <label className="send-chip" key={entry.id}>
                  <input type="radio" name="stock" value={entry.id} checked={stock?.id === entry.id} onChange={() => pickStock(entry.id)} />
                  <span className="send-chip-ticker">{entry.ticker}</span>
                  <span className="send-chip-name">{entry.name}</span>
                  <span className="send-chip-price">{entry.priceUsd8 === null ? 'No price' : usdPrice(entry.priceUsd8)}</span>
                </label>
              ))}
            </fieldset>
          ) : feed.state === 'loading' ? (
            <p className="send-status" role="status">
              Reading the stocks and their prices from the chain.
            </p>
          ) : (
            <p className="send-alert" role="status">
              The stock list is not loading right now. It comes straight from the chain, so nothing is shown rather than a guess. It fills in by itself when the
              chain answers.
            </p>
          )}
        </section>

        <section className="send-part" aria-labelledby="send-amount">
          <h2 className="send-label" id="send-amount">
            <span>2</span> How much
          </h2>
          <div className="send-amount">
            <label className="send-money">
              <span aria-hidden="true">$</span>
              <span className="sr-only">Amount in dollars</span>
              <input
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={typed}
                aria-describedby="send-amount-said"
                onChange={(event) => setTyped(event.target.value)}
              />
            </label>
            <div className="send-quick" role="group" aria-label="Quick amounts">
              {QUICK_AMOUNTS.map((amount) => (
                <button type="button" key={amount} className="send-quick-chip" aria-pressed={typed === amount} onClick={() => setTyped(amount)}>
                  ${amount}
                </button>
              ))}
            </div>
          </div>
          <p className="send-said" id="send-amount-said" role="status">
            {terms.ok ? `You pay in USDC from your own wallet, at the market price of the moment.` : TERMS_WORDS[terms.problem]}
          </p>
        </section>

        <section className="send-part" aria-labelledby="send-who">
          <h2 className="send-label" id="send-who">
            <span>3</span> For whom
          </h2>
          <div className="send-switch" role="group" aria-label="Who the gift is for">
            <button type="button" aria-pressed={!group} onClick={() => setGroup(false)}>
              One friend
            </button>
            <button type="button" aria-pressed={group} onClick={() => setGroup(true)}>
              A group
            </button>
          </div>
          {group ? (
            <>
              <label className="send-people">
                How many people
                <input type="text" inputMode="numeric" autoComplete="off" value={peopleTyped} onChange={(event) => setPeopleTyped(event.target.value)} />
              </label>
              <p className="send-said" role="status">
                {!termsOk || !terms.ok
                  ? `One link for 2 to ${BASE_LIMITS.mostPeople} people. The amount above is shared between them.`
                  : terms.feePaid
                    ? `Each person gets ${dollarsText(terms.each)}${shares === null ? '' : `, about ${shares} shares`}. One link opens for all of them, once each.`
                    : `Each person would get ${dollarsText(terms.each)}. Under 50 cents each, Moi does not pay the network fee for opening, so each person would pay their own.`}
              </p>
            </>
          ) : (
            <p className="send-said">One link, for one person. Whoever holds the link can open it, so send it to them alone.</p>
          )}
        </section>

        <section className="send-part" aria-labelledby="send-note">
          <h2 className="send-label" id="send-note">
            <span>4</span> A note
          </h2>
          <textarea
            className="send-note"
            rows={3}
            maxLength={NOTE_MOST}
            placeholder="Happy birthday. Your first stock."
            value={note}
            aria-describedby="send-note-said"
            onChange={(event) => setNote(event.target.value)}
          />
          <p className="send-said" id="send-note-said">
            {group
              ? 'A note on a drop is public: anyone can read it on the chain. Leave it empty if you like.'
              : 'Sealed on your device with the key inside the link. Only someone holding the link can read it. Leave it empty if you like.'}
          </p>
        </section>

        <section className="send-part" aria-labelledby="send-wait">
          <h2 className="send-label" id="send-wait">
            <span>5</span> How long it waits
          </h2>
          <fieldset className="send-waits">
            <legend className="sr-only">How long the gift waits</legend>
            {WAITS.map((entry) => (
              <label className="send-chip send-chip-plain" key={entry.seconds}>
                <input type="radio" name="wait" value={entry.seconds} checked={wait === entry.seconds} onChange={() => setWait(entry.seconds)} />
                <span>{entry.label}</span>
              </label>
            ))}
          </fieldset>
          <p className="send-said">If nobody opens the gift in that time, the shares come back to the wallet that sent them.</p>
        </section>

        <section className="send-part" aria-labelledby="send-go">
          <h2 className="send-label" id="send-go">
            <span>6</span> Send it
          </h2>
          <label className="send-declare">
            <input type="checkbox" checked={agreed} onChange={(event) => setAgreed(event.target.checked)} />
            <span>{DECLARATION_V1}</span>
          </label>
          <SendWallet
            stock={stock}
            total={termsOk && terms.ok ? terms.total : undefined}
            people={people}
            note={note}
            waitSeconds={wait}
            agreed={agreed}
          />
        </section>
      </div>

      <aside className="send-preview" aria-label="What your friend will get">
        <div className="send-preview-gift">
          <ClaimGift step="open" certificate={certificate} />
        </div>
        <dl className="send-sums">
          <div>
            <dt>You pay</dt>
            <dd>{terms.ok ? `${dollarsText(terms.total)} in USDC` : 'Set an amount'}</dd>
          </div>
          <div>
            <dt>{group ? 'Each person gets' : 'Your friend gets'}</dt>
            <dd>{shares === null || stock === undefined ? 'Shown once there is a price' : `About ${shares} shares of ${stock.name}`}</dd>
          </div>
          <div>
            <dt>Fee to open</dt>
            <dd>{terms.ok && !terms.feePaid ? 'Paid by each person' : 'Paid by Moi'}</dd>
          </div>
        </dl>
        <p className="send-preview-said">The share count is today&rsquo;s price. The exact count is set when the stock is bought.</p>
      </aside>
    </div>
  )
}

/** The send page: set a gift up, see what the receiver will get, and have the server check it. */
export function SendPage() {
  return (
    <GiftChoiceProvider>
      <Form />
    </GiftChoiceProvider>
  )
}
