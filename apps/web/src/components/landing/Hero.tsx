'use client'

import type { CSSProperties } from 'react'
import { GiftStage } from '@/components/gift/GiftStage.tsx'
import { VMark } from '@/components/gift/VMark.tsx'
import { sendHref } from '@/lib/chainChoice.ts'
import { giftCertificate } from '@/lib/giftFigures.ts'
import { Engraving } from './Engraving.tsx'
import { useGiftChoice } from './GiftChoice.tsx'
import { HeroProof } from './HeroProof.tsx'

// Each piece of the copy rises in turn. The number is its place in the queue, read by landing.css.
const turn = (place: number) => ({ '--turn': place }) as CSSProperties

/**
 * The stage: the words on the left and the gift on the right. The gift holds whatever stock and amount the
 * visitor has picked in the cards below, at the live price.
 */
export function Hero() {
  const { feed, chain, stock, sample, amountUsd } = useGiftChoice()
  const certificate = giftCertificate(sample, amountUsd, feed.state === 'loading')

  return (
    <section className="stage" aria-labelledby="hero-title">
      <div className="stage-backdrop" aria-hidden="true">
        <Engraving />
        <div className="stage-grain" />
      </div>

      <div className="stage-copy">
        <p className="stage-kicker rise" style={turn(0)}>
          <VMark width={14} />
          Tokenized stocks, sent as a link
        </p>
        <h1 className="hero-title" id="hero-title">
          <span className="hero-line rise" style={turn(1)}>
            Give someone
          </span>
          <span className="hero-line rise" style={turn(2)}>
            their <em>first stock.</em>
          </span>
        </h1>
        <p className="hero-sub rise" style={turn(3)}>
          Pick a stock, set an amount, send the link. Your friend opens it with just an email and the stock tokens are
          theirs. No wallet to set up, and Moi pays the network fee.
        </p>
        <div className="hero-actions rise" style={turn(4)}>
          {/* A plain anchor: /send's policy only reports while wallets are watched, and only a full page load gives it that policy instead of this page's enforced one (V3-C98). */}
          <a className="btn btn-gold" href={sendHref({ chain, stock, amountUsd })}>
            Send a stock
            <svg className="btn-arrow" viewBox="0 0 16 12" width="16" height="12" fill="none" aria-hidden="true" focusable="false">
              <path d="M1 6h13M9.5 1.5 14 6l-4.5 4.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </a>
          {/* A plain anchor: every page runs one script policy, and a full page load gives /open a fresh nonce of its own (C35, V3-C98). */}
          <a className="btn btn-line" href="/open">
            I have a link
          </a>
        </div>
        <HeroProof />
      </div>

      <GiftStage certificate={certificate} />
    </section>
  )
}
