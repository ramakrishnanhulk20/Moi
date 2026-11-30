'use client'

import { BASE_USDC } from '@moi/base/aero'
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { erc20Abi, type Address } from 'viem'
import { BNB_GUIDE_LINES } from '@/lib/bnbSendWords.ts'
import { readerFor } from '@/lib/giftRead.ts'
import { newcomerSteps, type StepState } from '@/lib/newcomerSteps.ts'
import { dollarsText } from '@/lib/sendTerms.ts'
import { BASE_MAINNET, fetchSponsor, sponsorPays, type Sponsor } from '@/lib/sponsor.ts'
import { shortAddress } from '@/lib/vaults.ts'

// The way in for someone with no wallet: a guide on the send page that makes a Base passkey wallet, tells them
// how to get USDC into it, and ticks each step off from what the chain shows, not from what they click.

const BALANCE_EVERY_MS = 6_000
const UNKNOWN: Sponsor = { state: 'unknown' }

const EXCHANGES = [
  { name: 'Coinbase', href: 'https://www.coinbase.com' },
  { name: 'KuCoin', href: 'https://www.kucoin.com' },
  { name: 'Bitget', href: 'https://www.bitget.com' },
] as const

/** Whether Moi will pay this wallet's network fee, asked again each time the page is back at rest. Asked only when `enabled`. */
export function useSponsor(enabled: boolean, address: Address | null, atRest: boolean): Sponsor {
  const [answer, setAnswer] = useState<Readonly<{ key: string; sponsor: Sponsor }> | null>(null)
  useEffect(() => {
    if (!enabled || !atRest) return undefined
    let alive = true
    void fetchSponsor(address ?? undefined).then((sponsor) => {
      if (alive) setAnswer({ key: address ?? '', sponsor })
    })
    return () => {
      alive = false
    }
  }, [enabled, address, atRest])
  return enabled && answer !== null && answer.key === (address ?? '') ? answer.sponsor : UNKNOWN
}

// The wallet's USDC on Base, read straight from the chain. It is read every few seconds while the wallet still
// needs more, and only while this tab is the one being looked at.
function useUsdcHeld(address: Address | null, total: bigint | undefined): bigint | null {
  const [seen, setSeen] = useState<Readonly<{ address: Address; amount: bigint }> | null>(null)
  const held = seen !== null && seen.address === address ? seen.amount : null
  const watching = newcomerSteps({ walletConnected: address !== null, usdcHeld: held, giftTotal: total, sent: false })[1] === 'current'
  useEffect(() => {
    if (address === null || !watching) return undefined
    let alive = true
    const read = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const amount = await readerFor(BASE_MAINNET)?.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: 'balanceOf', args: [address] })
        if (alive && amount !== undefined) setSeen({ address, amount })
      } catch {
        // The chain did not answer. The next read, a few seconds on, tries again.
      }
    }
    void read()
    const timer = window.setInterval(() => void read(), BALANCE_EVERY_MS)
    // Coming back from the exchange's tab should not wait out the rest of the interval.
    const wake = () => void read()
    document.addEventListener('visibilitychange', wake)
    return () => {
      alive = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [address, watching])
  return held
}

/** The line that says card payment is on its way. Shown for every chain, and again inside the guide. */
export function ComingSoon({ words }: { words: string }) {
  return (
    <p className="send-said">
      <span className="send-soon">COMING SOON</span> {words}
    </p>
  )
}

function Exchanges() {
  return (
    <>
      {EXCHANGES.map((exchange, index) => (
        <span key={exchange.name}>
          {index === 0 ? '' : index === EXCHANGES.length - 1 ? ' and ' : ', '}
          <a href={exchange.href} target="_blank" rel="noreferrer">
            {exchange.name}
          </a>
        </span>
      ))}
    </>
  )
}

function CopyAddress({ address }: { address: Address }) {
  const [copied, setCopied] = useState(false)
  const [failed, setFailed] = useState(false)
  const timer = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    [],
  )
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address)
      setFailed(false)
      setCopied(true)
      if (timer.current !== null) window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied(false), 2_000)
    } catch {
      // The browser would not copy, so the whole address is shown for the person to copy by hand.
      setFailed(true)
    }
  }
  return (
    <>
      <button type="button" className="send-link" onClick={() => void copy()}>
        {copied ? 'Copied' : 'Copy the address'}
      </button>
      {failed ? <code className="send-rail-address">{address}</code> : null}
    </>
  )
}

function RailItem({ index, state, title, children }: { index: number; state: StepState | 'plain'; title?: string; children: ReactNode }) {
  return (
    <li className="send-rail-item" data-state={state} aria-current={state === 'current' ? 'step' : undefined} style={{ '--rail-index': index } as CSSProperties}>
      <span className="send-rail-mark" aria-hidden="true">
        {state === 'done' ? (
          <svg viewBox="0 0 16 16" width="14" height="14">
            <path d="M3 8.5l3.2 3.2L13 4.8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : (
          index + 1
        )}
      </span>
      <div>
        {title === undefined ? null : (
          <p className="send-rail-title">
            {state === 'done' ? <span className="sr-only">Done: </span> : null}
            {title}
          </p>
        )}
        {children}
      </div>
    </li>
  )
}

function ExchangeRail({ steps, address, held, total, sponsor }: { steps: readonly [StepState, StepState, StepState]; address: Address | null; held: bigint | null; total: bigint | undefined; sponsor: Sponsor }) {
  const [wallet, funds, send] = steps
  return (
    <ol className="send-rail">
      <RailItem index={0} state={wallet} title="Make your wallet">
        {address !== null ? (
          <p className="send-rail-body">
            Your wallet: <span className="send-from">{shortAddress(address)}</span> <CopyAddress address={address} />
          </p>
        ) : (
          <p className="send-rail-body">Tap I&apos;m new: make me a wallet. Your phone or laptop secures it with your face or fingerprint.</p>
        )}
      </RailItem>
      <RailItem index={1} state={funds} title="Add USDC on the Base network">
        <p className="send-rail-body">
          In your exchange, withdraw USDC to your wallet&apos;s address. Choose the Base network and nothing else: sent on another network, the money does not arrive.
        </p>
        <p className="send-rail-body">
          Exchanges that send USDC on Base include <Exchanges />.
        </p>
        {address !== null && held !== null ? (
          <p className="send-rail-body send-rail-live" role="status">
            {funds === 'done'
              ? `Got it. Your wallet holds ${dollarsText(held)} USDC.`
              : `Your wallet holds ${dollarsText(held)} USDC.${total === undefined ? '' : ` This gift needs ${dollarsText(total)}.`}`}
          </p>
        ) : null}
      </RailItem>
      <RailItem index={2} state={send} title="Send your gift">
        <p className="send-rail-body">Check the gift above, then press Send. Your wallet asks you at least twice: first a free signature that proves the wallet is yours, then the payment.</p>
        <p className="send-rail-body">
          {sponsorPays(sponsor) ? 'Moi pays the network fee.' : 'Your wallet also needs a little ETH on Base to pay the network fee, a few cents.'}
        </p>
      </RailItem>
    </ol>
  )
}

function NewRail({ onNext }: { onNext: () => void }) {
  return (
    <>
      <p className="send-newcomer-intro">To pay for a gift you need USDC, a digital dollar. Until card payment arrives here, the way to get it is through an exchange.</p>
      <ol className="send-rail">
        <RailItem index={0} state="plain" title="Join an exchange that serves your country">
          <p className="send-rail-body">
            <Exchanges /> all work in many countries. Signing up asks for an ID check, which can take from a few minutes to a day.
          </p>
        </RailItem>
        <RailItem index={1} state="plain" title="Buy USDC there">
          <p className="send-rail-body">With a bank card or a local payment method the exchange offers. Buy the gift&apos;s amount and a dollar more.</p>
        </RailItem>
        <RailItem index={2} state="plain" title="Then come back here">
          <p className="send-rail-body">
            <button type="button" className="send-link" onClick={onNext}>
              Show me the next steps
            </button>
          </p>
        </RailItem>
      </ol>
    </>
  )
}

/**
 * Everything under the connect buttons for a Base stock: with no wallet, the line about the passkey wallet, the
 * coming-soon line and the guide's button; with the passkey wallet connected, the guide's button alone. The guide
 * opens itself when that wallet holds less USDC than the gift costs.
 */
export function Newcomer({ address, total, sponsor }: { address: Address | null; total: bigint | undefined; sponsor: Sponsor }) {
  const panel = useId()
  const [open, setOpen] = useState(false)
  const [choice, setChoice] = useState<'exchange' | 'new'>('exchange')
  const [openedFor, setOpenedFor] = useState<Address | null>(null)
  const held = useUsdcHeld(address, total)
  const steps = newcomerSteps({ walletConnected: address !== null, usdcHeld: held, giftTotal: total, sent: false })

  // Once per wallet: a person who closes the guide is not shown it again for the same wallet.
  if (address !== null && openedFor !== address && held !== null && total !== undefined && held < total) {
    setOpenedFor(address)
    setOpen(true)
  }

  return (
    <>
      {address === null ? (
        <>
          <p className="send-said">I&apos;m new makes a wallet secured by your face or fingerprint. Nothing to install, no secret words to write down.</p>
          <ComingSoon words="Pay by card, straight from this page." />
        </>
      ) : null}
      <button type="button" className="send-link" aria-expanded={open} aria-controls={panel} onClick={() => setOpen((now) => !now)}>
        No wallet or no crypto? See how it works
      </button>
      {open ? (
        <section className="send-newcomer" id={panel} aria-label="How to get a wallet and USDC">
          <div className="send-switch" role="group" aria-label="Where you are starting from">
            <button type="button" aria-pressed={choice === 'exchange'} onClick={() => setChoice('exchange')}>
              I have crypto on an exchange
            </button>
            <button type="button" aria-pressed={choice === 'new'} onClick={() => setChoice('new')}>
              I&apos;m new to crypto
            </button>
          </div>
          {choice === 'exchange' ? (
            <ExchangeRail steps={steps} address={address} held={held} total={total} sponsor={sponsor} />
          ) : (
            <NewRail onNext={() => setChoice('exchange')} />
          )}
          <ComingSoon words="Card payment straight from this page, for most countries." />
        </section>
      ) : null}
    </>
  )
}

// A line of the BNB Chain guide, with the one word that is a link set as a link.
function GuideLine({ text, link }: { text: string; link?: Readonly<{ word: string; href: string }> | undefined }) {
  const [before = '', after = ''] = link === undefined ? [text] : text.split(link.word)
  return (
    <p className="send-rail-body">
      {before}
      {link === undefined ? null : (
        <a href={link.href} target="_blank" rel="noreferrer">
          {link.word}
        </a>
      )}
      {after}
    </p>
  )
}

/**
 * The way in for someone with no wallet who wants to send a BNB Chain stock: the same link as the Base guide, and
 * under it one panel of three numbered lines. There is no passkey wallet on BNB Chain, so there are no tabs.
 */
export function BnbNewcomer() {
  const panel = useId()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" className="send-link" aria-expanded={open} aria-controls={panel} onClick={() => setOpen((now) => !now)}>
        No wallet or no crypto? See how it works
      </button>
      {open ? (
        <section className="send-newcomer" id={panel} aria-label="How to get a wallet and USDT on BNB Chain">
          <ol className="send-rail">
            {BNB_GUIDE_LINES.map((line, index) => (
              <RailItem key={line.text} index={index} state="plain">
                <GuideLine text={line.text} link={line.link} />
              </RailItem>
            ))}
          </ol>
        </section>
      ) : null}
    </>
  )
}
