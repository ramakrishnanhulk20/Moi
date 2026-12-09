'use client'

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { VMark } from '@/components/gift/VMark.tsx'
import { CHAIN_CARDS, chainStocks, stockCountText } from '@/lib/chainChoice.ts'
import { shareCount, usdPrice } from '@/lib/giftFigures.ts'
import { currentVaultOn } from '@/lib/vaults.ts'
import { AMOUNTS_USD, useGiftChoice } from './GiftChoice.tsx'
import { useSeen } from './useSeen.ts'

// The one hand-timed claim on record: gift 11 on BNB Chain, opened on a phone with Google on 9 October 2026.
const TIMED_CLAIM = Object.freeze({
  seconds: 25,
  when: '9 Oct 2026',
  where: 'BNB Chain',
  proof: 'https://bscscan.com/tx/0x9342094463ac3c5b725b061e6f6a8e9a40da25041e2f43931c28c37ef4b7c73d',
})

const SCRAMBLE_MS = 520
const KEY_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
// Ten is how many stocks a gift can hold today, so the waiting grid is the size of the list that replaces it.
const WAITING_CHIPS = 10

function Card({ tone, place, children }: { tone: 'paper' | 'gold' | 'ink'; place: number; children: ReactNode }) {
  const [element, seen] = useSeen<HTMLElement>()
  return (
    <article className={`card card-${tone} reveal`} data-seen={seen ? 'true' : 'false'} style={{ '--turn': place } as CSSProperties} ref={element}>
      {children}
    </article>
  )
}

function PickCard() {
  const { feed, chain, stock, shown, amountUsd, pickChain, pickStock, pickAmount } = useGiftChoice()
  const priced = stock !== undefined && stock.priceUsd8 !== null

  return (
    <Card tone="paper" place={0}>
      <div className="card-ui">
        <p className="card-step">01</p>
        {feed.state === 'loading' || chain === undefined ? (
          <div className="pick-stocks" role="status" aria-label="Loading the stock list">
            {Array.from({ length: WAITING_CHIPS }, (_, index) => (
              <span className="pick-chip pick-chip-waiting" key={index} />
            ))}
          </div>
        ) : feed.state === 'error' ? (
          <p className="card-problem" role="status">
            The price list is not loading right now. It comes from Base&rsquo;s own price feed, or from Binance on BNB
            Chain, so nothing is shown rather than a guess. It will fill in by itself when the chain answers.
          </p>
        ) : chain === null ? (
          <div className="pick-chains" role="group" aria-label="Chain">
            {CHAIN_CARDS.map((card) => (
              <button type="button" className="pick-chain" key={card.chain} onClick={() => pickChain(card.chain)}>
                <span className="pick-chain-name">{card.name}</span>
                <span className="pick-chain-line">{card.pay}</span>
                <span className="pick-chain-count">{stockCountText(chainStocks(feed.stocks, card.chain).length)}</span>
              </button>
            ))}
          </div>
        ) : (
          <>
            <div className="pick-switch" role="group" aria-label="Chain">
              {CHAIN_CARDS.map((card) => (
                <button type="button" key={card.chain} aria-pressed={chain === card.chain} onClick={() => pickChain(card.chain)}>
                  {card.name}
                </button>
              ))}
            </div>
            {shown.length > 0 ? (
              <fieldset className="pick-stocks" key={chain}>
                <legend className="sr-only">Stock</legend>
                {shown.map((entry) => (
                  <label className="pick-chip" key={entry.id}>
                    <input type="radio" name="stock" value={entry.id} checked={stock?.id === entry.id} onChange={() => pickStock(entry.id)} />
                    <span className="pick-ticker">{entry.ticker}</span>
                    <span className="pick-price">{entry.priceUsd8 === null ? 'No price' : usdPrice(entry.priceUsd8)}</span>
                  </label>
                ))}
              </fieldset>
            ) : (
              <p className="card-problem" role="status">
                The price list is not loading right now. It comes from Base&rsquo;s own price feed, or from Binance on
                BNB Chain, so nothing is shown rather than a guess. It will fill in by itself when the chain answers.
              </p>
            )}
          </>
        )}

        <fieldset className="pick-amounts">
          <legend className="sr-only">Amount</legend>
          {AMOUNTS_USD.map((amount) => (
            <label className="pick-chip pick-chip-amount" key={amount}>
              <input type="radio" name="amount" value={amount} checked={amountUsd === amount} onChange={() => pickAmount(amount)} />
              <span>${amount}</span>
            </label>
          ))}
        </fieldset>

        <p className="pick-result" aria-live="polite">
          {priced ? (
            <>
              <span>
                <span className="pick-source">About </span>
                <span className="pick-figure">{shareCount(amountUsd, stock.priceUsd8)}</span>
              </span>
              <span className="pick-what">
                shares of {stock.name} for ${amountUsd}
              </span>
              <span className="pick-source">
                At {usdPrice(stock.priceUsd8)} a share · held on {stock.chain}
              </span>
            </>
          ) : stock !== undefined ? (
            <span className="pick-what">{stock.name} has no price on the chain right now.</span>
          ) : chain === null ? (
            <span className="pick-what">Pick a chain to see its stocks at live prices.</span>
          ) : null}
        </p>
      </div>
      <h3 className="card-title">Pick a stock</h3>
      <p className="card-text">
        Prices come live. Base prices come from the chain&rsquo;s own price feed, BNB Chain prices from Binance.
        Change the stock or the amount, and the gift above changes with you.
      </p>
    </Card>
  )
}

type SampleLink = Readonly<{ host: string; path: string; key: string }>

// Built by the same code that writes real gift links, with a key drawn on this device. A new gift's link names its
// chain and its vault, so the sample names the vault new gifts go to. The gift number is made up, which is why the
// card calls the link a sample.
export async function makeSampleLink(chainId: 8453 | 56): Promise<SampleLink | undefined> {
  const vault = currentVaultOn(chainId)
  if (vault === null) return undefined
  const { claimKeyFragment, giftPath } = await import('@moi/escrow/link')
  const bytes = crypto.getRandomValues(new Uint8Array(34))
  const key = `0x${Array.from(bytes.subarray(0, 32), (byte) => byte.toString(16).padStart(2, '0')).join('')}` as const
  const giftId = BigInt(100 + (((bytes[32] ?? 0) << 8) | (bytes[33] ?? 0)) % 900)
  try {
    return { host: window.location.host, path: giftPath(chainId, vault.address, giftId), key: claimKeyFragment(key) }
  } catch {
    // One draw in 2^128 is not a usable key. The card keeps the link it already shows.
    return undefined
  }
}

/** Draws `text` by settling it left to right out of random letters. With reduced motion it is simply shown. */
function Scramble({ text }: { text: string }) {
  const element = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const node = element.current
    if (!node) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      node.textContent = text
      return
    }
    const started = performance.now()
    let frame = 0
    const draw = (now: number) => {
      const settled = Math.floor(((now - started) / SCRAMBLE_MS) * text.length)
      if (settled >= text.length) {
        node.textContent = text
        return
      }
      let shown = text.slice(0, settled)
      for (let index = settled; index < text.length; index += 1) shown += KEY_LETTERS[Math.floor(Math.random() * KEY_LETTERS.length)]
      node.textContent = shown
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(frame)
  }, [text])
  return <span className="link-key" ref={element} aria-hidden="true" />
}

function LinkCard() {
  const { stock: picked, sample: onStage } = useGiftChoice()
  // Before a chain is picked, the sample link is drawn for the stock the gift on the stage shows.
  const stock = picked ?? onStage
  const chainId = stock === undefined ? undefined : stock.bnb === true ? 56 : 8453
  const [sample, setSample] = useState<SampleLink | null>(null)
  const [round, setRound] = useState(0)

  useEffect(() => {
    if (chainId === undefined) return
    let live = true
    void makeSampleLink(chainId).then((next) => {
      if (live && next !== undefined) setSample(next)
    })
    return () => {
      live = false
    }
  }, [chainId, round])

  return (
    <Card tone="gold" place={1}>
      <div className="card-ui">
        <p className="card-step">02</p>
        <div className="link-ticket">
          <p className="link-label">Sample link, made on this device just now</p>
          {sample === null ? (
            <p className="link-text link-text-waiting" role="status" aria-label="Making a sample link" />
          ) : (
            <p className="link-text">
              <span className="sr-only">
                {sample.host}
                {sample.path}#{sample.key}
              </span>
              <span aria-hidden="true">
                {sample.host}
                {sample.path}
              </span>
              <span className="link-hash" aria-hidden="true">
                #
              </span>
              <Scramble text={sample.key} />
            </p>
          )}
          <button type="button" className="btn btn-small btn-ink" onClick={() => setRound(round + 1)} disabled={chainId === undefined}>
            Make another
          </button>
        </div>
        <dl className="link-parts">
          <div>
            <dt>Before the #</dt>
            <dd>Which vault and which gift it is.</dd>
          </div>
          <div>
            <dt>After the #</dt>
            <dd>The key that opens it. A browser never sends this part to a server.</dd>
          </div>
        </dl>
      </div>
      <h3 className="card-title">One link</h3>
      <p className="card-text">
        The whole gift is one link. Send it in a text, an email or a card. Whoever holds the link can open the gift,
        so treat it like cash.
      </p>
    </Card>
  )
}

const OPEN_STEPS = ['Opens the link', 'Signs in with an email or Google', 'Holds the stock token'] as const

function OpenCard() {
  return (
    <Card tone="ink" place={2}>
      <div className="card-ui">
        <p className="card-step">03</p>
        <p className="open-time">
          <span className="open-seconds">{TIMED_CLAIM.seconds}</span>
          <span className="open-unit">seconds</span>
        </p>
        <ol className="open-steps">
          {OPEN_STEPS.map((step, index) => (
            <li key={step} style={{ '--turn': index } as CSSProperties}>
              <svg viewBox="0 0 20 20" width="20" height="20" fill="none" aria-hidden="true" focusable="false">
                <circle cx="10" cy="10" r="9" className="open-ring" />
                <path d="M6 10.4 8.8 13 14 7.4" className="open-tick" pathLength={1} />
              </svg>
              {step}
            </li>
          ))}
        </ol>
        <p className="open-source">
          Timed by hand with a stopwatch on a phone, {TIMED_CLAIM.when}, on {TIMED_CLAIM.where}. The chain shows the claim, not the timing.{' '}
          <a href={TIMED_CLAIM.proof} target="_blank" rel="noreferrer">
            See that claim
          </a>
        </p>
      </div>
      <h3 className="card-title">Opens in seconds</h3>
      <p className="card-text">No app to install and no wallet to set up. Your friend signs in, and Moi pays the network fee.</p>
    </Card>
  )
}

/** The section under the stage: three cards, each holding a working piece of the product. */
export function HowItTravels() {
  return (
    <section className="how" id="how" aria-labelledby="how-title">
      <div className="how-head">
        <h2 className="how-title" id="how-title">
          How a gift{' '}
          <span className="how-glyph" aria-hidden="true">
            <VMark width={44} />
          </span>{' '}
          travels
        </h2>
        <p className="how-note">Three small moves. The first two are yours. The last one is your friend&rsquo;s.</p>
      </div>
      <div className="cards">
        <PickCard />
        <LinkCard />
        <OpenCard />
      </div>
      <noscript>
        <style>{'.reveal{opacity:1;translate:none}'}</style>
      </noscript>
    </section>
  )
}
