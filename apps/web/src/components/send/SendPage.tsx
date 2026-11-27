'use client'

import { DECLARATION_V1 } from '@moi/base/declaration'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useState, useSyncExternalStore } from 'react'
import type { CertificateProps } from '@/components/gift/Certificate.tsx'
import { ClaimGift } from '@/components/gift/GiftStage.tsx'
import { VMark } from '@/components/gift/VMark.tsx'
import { GiftChoiceProvider, useGiftChoice } from '@/components/landing/GiftChoice.tsx'
import { BNB_DECLARATION } from '@/lib/bnbDeclaration.ts'
import { CHAIN_CARDS, amountFromQuery, chainStocks, noQuery, readQuery, stockCountText, watchQuery } from '@/lib/chainChoice.ts'
import { BNB_NO_GROUP_WORDS, BNB_NO_PRICE_WORDS, BNB_PAYS_WORDS, BNB_TERMS_WORDS, BNB_WAIT_WORDS, usdtText } from '@/lib/bnbSendWords.ts'
import { sharesForUsdc, usdPrice } from '@/lib/giftFigures.ts'
import { BASE_LIMITS, WAITS, checkBnbTerms, checkTerms, dollarsText, noteFits, usdcFromDollars, waitsWithin } from '@/lib/sendTerms.ts'
import { NOTE_TOO_LONG, TERMS_WORDS, noNewGiftsWords } from '@/lib/sendWords.ts'
import { listMaking, listSent, watchSentGifts } from '@/lib/sentGifts.ts'
import { BASE_MAINNET_SERVICE_END } from '@/lib/vaults.ts'
import type { SendPhase } from './SendWallet.tsx'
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
  const { feed, chain, stock, shown, pickChain, pickStock } = useGiftChoice()
  // Until a chain is picked, the rest of the form has nothing to be about, so it is shown dimmed and cannot be used.
  const picked = chain === 'base' || chain === 'bnb'
  const waiting = !picked
  // A link such as /send?amount=100 opens with that amount. It is read once the page is awake, so the server's page and
  // the browser's first paint agree, and it gives way as soon as the sender types. An amount that cannot be read is skipped.
  const query = useSyncExternalStore(watchQuery, readQuery, noQuery)
  const [edited, setTyped] = useState<string | null>(null)
  const typed = edited ?? amountFromQuery(query) ?? '25'
  const [groupPicked, setGroup] = useState(false)
  const [peopleTyped, setPeopleTyped] = useState('10')
  const [note, setNote] = useState('')
  const [wait, setWait] = useState<number>(WAITS[1].seconds)
  // The device clock when the page opened. It only decides which waits to offer; the gift's expiry is set from
  // the chain's own clock when it is checked.
  const [openedAt] = useState(() => Math.floor(Date.now() / 1000))
  // The chain whose declaration was ticked. Each chain asks its own sentence, so a tick on one is no tick on the other.
  const [agreedOn, setAgreedOn] = useState<'base' | 'bnb' | null>(null)
  const [phase, setPhase] = useState<SendPhase>('idle')
  // The exact share count the server priced, kept with the form it was priced for.
  const [exact, setExact] = useState<Readonly<{ formKey: string; shares: string }> | null>(null)
  // How many gifts this browser has on record. Zero on the server and until the page wakes up.
  const onRecord = useSyncExternalStore(
    watchSentGifts,
    () => listSent().length + listMaking().length,
    () => 0,
  )

  // BNB Chain has no drops: a gift there is for one friend, whatever was picked while a Base stock was chosen.
  const bnb = stock?.bnb === true
  const group = groupPicked && !bnb
  const declared = bnb ? 'bnb' : 'base'
  const agreed = agreedOn === declared
  const people = group ? Number(peopleTyped) : 1
  const terms = bnb ? checkBnbTerms(usdcFromDollars(typed)) : checkTerms(usdcFromDollars(typed), group && !/^[1-9][0-9]{0,2}$/.test(peopleTyped) ? 0 : people)
  const termsOk = terms.ok && !(group && people < 2)
  // BNB Chain's vault has no service end, so every wait is on offer there.
  const serviceEnd = bnb ? null : BASE_MAINNET_SERVICE_END
  const offered = waitsWithin(openedAt, serviceEnd)
  // A choice the vault would now refuse falls back to the longest wait it still takes.
  const chosenWait = offered.some((entry) => entry.seconds === wait) ? wait : offered.at(-1)?.seconds
  const noteOk = noteFits(note, people)
  const priced = stock !== undefined && stock.priceUsd8 !== null
  const formKey = [stock?.id, typed, group ? peopleTyped : '1', note, chosenWait, agreed].join('|')
  const settled = exact !== null && exact.formKey === formKey ? exact.shares : null
  const shares = settled ?? (terms.ok && priced ? sharesForUsdc(terms.each, stock.priceUsd8) : null)
  const locked = phase !== 'idle'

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
        {onRecord > 0 ? (
          <p className="send-yours">
            <Link href="/sent">Your gifts</Link>: the ones sent from this browser, with their links.
          </p>
        ) : null}

        <div className="send-setup" inert={locked} data-locked={locked ? 'true' : undefined}>
        <section className="send-part" aria-labelledby="send-stock">
          <h2 className="send-label" id="send-stock">
            <span>1</span> The stock
          </h2>
          {feed.state === 'loading' || chain === undefined ? (
            <p className="send-status" role="status">
              Reading the stocks and their prices from the chain.
            </p>
          ) : feed.state === 'error' ? (
            <p className="send-alert" role="status">
              The stock list is not loading right now. It comes straight from the chain, so nothing is shown rather than a guess. It fills in by itself when the
              chain answers.
            </p>
          ) : chain === null ? (
            <>
              <p className="send-said send-chain-lead">Pick the chain you will pay from. You can switch at any time.</p>
              <div className="send-chains" role="group" aria-label="Chain">
                {CHAIN_CARDS.map((card) => {
                  const count = chainStocks(feed.stocks, card.chain).length
                  return (
                    <button type="button" className="send-chain" key={card.chain} onClick={() => pickChain(card.chain)}>
                      <span className="send-chain-name">{card.name}</span>
                      <span className="send-chain-line">{card.pay}</span>
                      <span className="send-chain-line">{card.who}</span>
                      <span className="send-chain-count">{stockCountText(count)}</span>
                    </button>
                  )
                })}
              </div>
            </>
          ) : (
            <>
              <div className="send-switch send-chain-switch" role="group" aria-label="Chain">
                {CHAIN_CARDS.map((card) => (
                  <button type="button" key={card.chain} aria-pressed={chain === card.chain} onClick={() => pickChain(card.chain)}>
                    {card.name}
                  </button>
                ))}
              </div>
              <p className="send-said">{CHAIN_CARDS.find((card) => card.chain === chain)?.said}</p>
              {shown.length > 0 ? (
                <fieldset className="send-stocks" key={chain}>
                  <legend className="sr-only">Stock</legend>
                  {shown.map((entry) => {
                    // A BNB Chain stock with no price cannot be bought at a price the sender has seen, so it cannot be picked.
                    const unpriced = entry.bnb === true && entry.priceUsd8 === null
                    return (
                      <label className="send-chip" key={entry.id}>
                        <input type="radio" name="stock" value={entry.id} checked={stock?.id === entry.id} disabled={unpriced} onChange={() => pickStock(entry.id)} />
                        <span className="send-chip-ticker">{entry.ticker}</span>
                        <span className="send-chip-name">
                          <span className="send-chip-line">{entry.name}</span>
                        </span>
                        {unpriced ? (
                          <span className="send-chip-name">{BNB_NO_PRICE_WORDS}</span>
                        ) : (
                          <span className="send-chip-price">{entry.priceUsd8 === null ? 'No price' : usdPrice(entry.priceUsd8)}</span>
                        )}
                      </label>
                    )
                  })}
                </fieldset>
              ) : (
                <p className="send-alert" role="status">
                  {"This chain's stock list is not loading right now. It comes straight from the chain, so nothing is shown rather than a guess. It fills in by itself when the chain answers."}
                </p>
              )}
            </>
          )}
        </section>

        <section className="send-part" aria-labelledby="send-amount" inert={waiting} data-waiting={waiting ? 'true' : undefined}>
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
            {terms.ok
              ? bnb
                ? BNB_PAYS_WORDS
                : picked
                  ? 'You pay in USDC from your own wallet, at the market price of the moment.'
                  : 'You pay from your own wallet, at the market price of the moment.'
              : (bnb ? BNB_TERMS_WORDS : TERMS_WORDS)[terms.problem]}
          </p>
        </section>

        <section className="send-part" aria-labelledby="send-who" inert={waiting} data-waiting={waiting ? 'true' : undefined}>
          <h2 className="send-label" id="send-who">
            <span>3</span> For whom
          </h2>
          <div className="send-switch" role="group" aria-label="Who the gift is for">
            <button type="button" aria-pressed={!group} onClick={() => setGroup(false)}>
              One friend
            </button>
            <button type="button" aria-pressed={group} disabled={bnb} onClick={() => setGroup(true)}>
              A group
            </button>
          </div>
          {bnb ? <p className="send-said">{BNB_NO_GROUP_WORDS}</p> : null}
          {group ? (
            <>
              <label className="send-people">
                How many people
                <input type="text" inputMode="numeric" autoComplete="off" value={peopleTyped} onChange={(event) => setPeopleTyped(event.target.value)} />
              </label>
              <p className="send-said" role="status">
                {!termsOk || !terms.ok
                  ? `One link for 2 to ${BASE_LIMITS.mostPeople} people. The amount above is shared between them.`
                  : `Each person gets ${dollarsText(terms.each)}${shares === null ? '' : `, about ${shares} shares`}. One link opens for all of them, once each.`}
              </p>
            </>
          ) : (
            <p className="send-said">One link, for one person. Whoever holds the link can open it, so send it to them alone.</p>
          )}
        </section>

        <section className="send-part" aria-labelledby="send-note" inert={waiting} data-waiting={waiting ? 'true' : undefined}>
          <h2 className="send-label" id="send-note">
            <span>4</span> A note
          </h2>
          <textarea
            className="send-note"
            rows={3}
            maxLength={NOTE_MOST}
            placeholder="Happy birthday. Your first stock."
            value={note}
            aria-describedby={noteOk ? 'send-note-said' : 'send-note-long send-note-said'}
            aria-invalid={noteOk ? undefined : true}
            onChange={(event) => setNote(event.target.value)}
          />
          {noteOk ? null : (
            <p className="send-alert" id="send-note-long" role="status">
              {NOTE_TOO_LONG}
            </p>
          )}
          <p className="send-said" id="send-note-said">
            {group
              ? 'A note on a drop is public: anyone can read it on the chain. Leave it empty if you like.'
              : 'Sealed on your device with the key inside the link. Only someone holding the link can read it. Leave it empty if you like.'}
          </p>
        </section>

        <section className="send-part" aria-labelledby="send-wait" inert={waiting} data-waiting={waiting ? 'true' : undefined}>
          <h2 className="send-label" id="send-wait">
            <span>5</span> How long it waits
          </h2>
          {chosenWait === undefined ? (
            <p className="send-alert" role="status">
              {noNewGiftsWords(serviceEnd)}
            </p>
          ) : (
            <>
              <fieldset className="send-waits">
                <legend className="sr-only">How long the gift waits</legend>
                {offered.map((entry) => (
                  <label className="send-chip send-chip-plain" key={entry.seconds}>
                    <input type="radio" name="wait" value={entry.seconds} checked={chosenWait === entry.seconds} onChange={() => setWait(entry.seconds)} />
                    <span>{entry.label}</span>
                  </label>
                ))}
              </fieldset>
              {!picked ? null : bnb ? (
                <p className="send-said">
                  {BNB_WAIT_WORDS.before}
                  <Link href="/sent">{BNB_WAIT_WORDS.link}</Link>
                  {BNB_WAIT_WORDS.after}
                </p>
              ) : (
                <p className="send-said">If nobody opens the gift in that time, the shares come back to the wallet that sent them.</p>
              )}
            </>
          )}
        </section>
        </div>

        <section className="send-part" aria-labelledby="send-go" inert={waiting} data-waiting={waiting ? 'true' : undefined}>
          <h2 className="send-label" id="send-go">
            <span>6</span> Send it
          </h2>
          {picked ? (
            <>
              <label className="send-declare" inert={locked} data-locked={locked ? 'true' : undefined}>
                <input type="checkbox" checked={agreed} onChange={(event) => setAgreedOn(event.target.checked ? declared : null)} />
                <span>{bnb ? BNB_DECLARATION : DECLARATION_V1}</span>
              </label>
              <SendWallet
                stock={stock}
                total={termsOk && terms.ok && noteOk && chosenWait !== undefined ? terms.total : undefined}
                people={people}
                note={note}
                waitSeconds={chosenWait ?? wait}
                agreed={agreed}
                held={!noteOk ? NOTE_TOO_LONG : chosenWait === undefined ? noNewGiftsWords(serviceEnd) : undefined}
                formKey={formKey}
                onPhase={setPhase}
                onExact={setExact}
              />
            </>
          ) : (
            <p className="send-said">Pick a chain in step 1 first. Then you can connect a wallet here.</p>
          )}
        </section>
      </div>

      <aside className="send-preview" aria-label="What your friend will get">
        <div className="send-preview-gift">
          <ClaimGift step={phase === 'linked' ? 'sealed' : 'open'} certificate={certificate} />
        </div>
        <dl className="send-sums">
          <div>
            <dt>You pay</dt>
            <dd>{terms.ok ? (bnb ? usdtText(dollarsText(terms.total)) : picked ? `${dollarsText(terms.total)} in USDC` : dollarsText(terms.total)) : 'Set an amount'}</dd>
          </div>
          <div>
            <dt>{group ? 'Each person gets' : 'Your friend gets'}</dt>
            <dd>{shares === null || stock === undefined ? 'Shown once there is a price' : `${settled === null ? 'About' : 'Exactly'} ${shares} shares of ${stock.name}`}</dd>
          </div>
          <div>
            <dt>Fee to open</dt>
            <dd>Paid by Moi</dd>
          </div>
        </dl>
        <p className="send-preview-said">
          {phase === 'linked'
            ? 'Sealed, and waiting for whoever holds the link.'
            : settled === null
              ? "The share count is today's price. The exact count is set when Moi checks the gift."
              : 'This is the count the gift is set at. It holds until you send, or for a few minutes.'}
        </p>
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
