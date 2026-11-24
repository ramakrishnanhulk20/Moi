'use client'

import type { GiftRoute } from '@moi/base/link'
import { Fragment, useEffect, useState } from 'react'
import { generatePrivateKey } from 'viem/accounts'
import { applyEvent, newSheet, type SendEvent, type SendStopped, type Sheet } from '@/lib/sendRun.ts'
import type { MakingGift } from '@/lib/sentGifts.ts'
import { LinkCard } from './LinkCard.tsx'
import { CheckedGift, StoppedGift } from './SendPanels.tsx'
import { SendSheet } from './SendSheet.tsx'
import { Unfinished } from './Unfinished.tsx'
import './send.css'

// A workbench, not a page of the product: it exists only on a developer's machine. It shows the screens between
// pressing Send and holding the link, which cannot be reached for real until a vault is on a main network. The
// stock, the amounts and the steps are set by hand here and nothing on this page talks to a wallet.

const NAME = 'NVIDIA'
const DOLLARS = '$25'
const STEP_MS = 1_300

const FOUR_CALLS: readonly SendEvent[] = [
  { kind: 'path', path: 'plain' },
  { kind: 'row', row: 'allow_usdc', state: 'in_wallet' },
  { kind: 'row', row: 'allow_usdc', state: 'confirming' },
  { kind: 'row', row: 'allow_usdc', state: 'done' },
  { kind: 'row', row: 'buy', state: 'in_wallet' },
  { kind: 'row', row: 'buy', state: 'confirming' },
  { kind: 'row', row: 'buy', state: 'done' },
  { kind: 'row', row: 'recheck', state: 'working' },
  { kind: 'row', row: 'recheck', state: 'done' },
  { kind: 'row', row: 'allow_stock', state: 'in_wallet' },
  { kind: 'row', row: 'allow_stock', state: 'confirming' },
  { kind: 'row', row: 'allow_stock', state: 'done' },
  { kind: 'row', row: 'seal', state: 'in_wallet' },
  { kind: 'row', row: 'seal', state: 'confirming' },
  { kind: 'row', row: 'seal', state: 'done' },
  { kind: 'row', row: 'read', state: 'working' },
  { kind: 'row', row: 'read', state: 'done' },
]

const ONE_CALL: readonly SendEvent[] = [
  { kind: 'path', path: 'batch' },
  { kind: 'row', row: 'together', state: 'in_wallet' },
  { kind: 'row', row: 'together', state: 'confirming' },
  { kind: 'row', row: 'together', state: 'done' },
  { kind: 'row', row: 'read', state: 'working' },
  { kind: 'row', row: 'read', state: 'done' },
]

const STOPS: readonly Readonly<{ label: string; stop: SendStopped }>[] = [
  { label: 'The sender said no in their wallet, before anything was spent', stop: { kind: 'stopped', reason: 'wallet_refused', holding: 'nothing' } },
  { label: 'The stock is bought, and the stock is on hold when the gift is priced again', stop: { kind: 'stopped', reason: 'server_refused', holding: 'stock', code: 'pricing_hold' } },
  { label: 'The gift was sent and the chain has not confirmed it', stop: { kind: 'stopped', reason: 'unconfirmed', holding: 'in_flight' } },
  { label: 'A one-signature send that the chain undid', stop: { kind: 'stopped', reason: 'batch_failed', holding: 'nothing' } },
]

// Walks a list of steps the way a real send would report them, so the motion of the list can be watched.
function Played({ events, title, start }: { events: readonly SendEvent[]; title: string; start: number }) {
  const [at, setAt] = useState(start)
  const [turn, setTurn] = useState(0)

  useEffect(() => {
    if (turn === 0) return undefined
    const timer = window.setInterval(() => setAt((now) => (now >= events.length ? now : now + 1)), STEP_MS)
    return () => window.clearInterval(timer)
  }, [turn, events.length])

  const sheet = events.slice(0, at).reduce<Sheet>((now, event) => applyEvent(now, event), newSheet('plain'))
  return (
    <div className="send-wallet">
      <p className="send-said">
        {title}{' '}
        <button
          type="button"
          className="send-link"
          onClick={() => {
            setAt(1)
            setTurn((count) => count + 1)
          }}
        >
          Play it
        </button>
      </p>
      <SendSheet sheet={sheet} name={NAME} dollars={DOLLARS} chain="Base" explorerTx={undefined} />
    </div>
  )
}

/** The send flow's unreachable screens, side by side, for looking at. Development only. */
export function SendLab() {
  // A throwaway key, made on this page, so the link card has something to hide. It opens nothing.
  const [claimKey] = useState(() => generatePrivateKey())
  const [route] = useState<GiftRoute>(() => ({ chainId: 84532, giftId: 262n }))
  const making: MakingGift = {
    chainId: 8453,
    sender: '0x1111111111111111111111111111111111111111',
    claimKey,
    firstId: '1',
    stock: '0xb200000000000000000000C2e324d24d7eEcd1fb',
    ticker: 'NVDA',
    name: NAME,
    usdcIn: '25000000',
    people: 1,
    expiry: '1800604800',
    note: '0x',
    madeAt: 1_795_000_000,
    stage: 'bought',
    stoppedAt: null,
  }
  const nothing = () => undefined

  return (
    <div className="send">
      <div className="send-form">
        <p className="send-kicker">Workbench</p>
        <h1 className="send-title">Send, after the button.</h1>
        <p className="send-said">
          The screens between pressing Send and holding the link. They need a vault on a main network, so here the stock, the amounts and the steps are set by hand. Nothing on this
          page talks to a wallet, and this page does not exist on the live site.
        </p>

        <section className="send-part">
          <h2 className="send-label">
            <span>A</span> The price check came back
          </h2>
          <div className="send-wallet">
            <CheckedGift name={NAME} usdcIn={25_000_000n} people={1} counts={{ gift: 6_120_000n, each: 6_120_000n, change: 61_800n }} moved={false} busy={false} onSend={nothing} />
            <CheckedGift name={NAME} usdcIn={50_000_000n} people={10} counts={{ gift: 12_240_000n, each: 1_224_000n, change: 123_600n }} moved busy={false} onSend={nothing} />
          </div>
        </section>

        <section className="send-part">
          <h2 className="send-label">
            <span>B</span> While the gift is made
          </h2>
          <Played events={ONE_CALL} title="A wallet that signs once." start={2} />
          <Played events={FOUR_CALLS} title="A wallet that signs four times." start={11} />
        </section>

        <section className="send-part">
          <h2 className="send-label">
            <span>C</span> When it stops partway
          </h2>
          <div className="send-wallet">
            {STOPS.map(({ label, stop }) => (
              <Fragment key={label}>
                <p className="send-said">{label}.</p>
                <StoppedGift stop={stop} name={NAME} feeCoin="ETH" onFinish={nothing} onBack={nothing} />
              </Fragment>
            ))}
          </div>
        </section>

        <section className="send-part">
          <h2 className="send-label">
            <span>D</span> The link
          </h2>
          <p className="send-said">Read from a real test gift on Base Sepolia. The key behind the dots was made on this page and opens nothing.</p>
          <div className="send-wallet">
            <LinkCard route={route} claimKey={claimKey} kept people={3} chain="Base" onAgain={nothing} />
          </div>
        </section>

        <section className="send-part">
          <h2 className="send-label">
            <span>E</span> Coming back to a gift that did not finish
          </h2>
          <div className="send-wallet">
            <Unfinished
              lines={[{ kind: 'found', giftId: 41n }, { kind: 'bought', making, tooLate: false }, { kind: 'in_flight', making }]}
              wallet={null}
              busy={false}
              onFinish={nothing}
              onForget={nothing}
              onLook={nothing}
            />
          </div>
        </section>
      </div>
    </div>
  )
}
