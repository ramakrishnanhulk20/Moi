'use client'

import { sendHref } from '@/lib/chainChoice.ts'
import { useGiftChoice } from './GiftChoice.tsx'

/** The last word before the footer: one sentence and the way in. The way in carries what the visitor picked above. */
export function Closing() {
  const { chain, stock, amountUsd } = useGiftChoice()
  return (
    <section className="closing" aria-labelledby="closing-title">
      <h2 className="closing-title" id="closing-title">
        Someone you know has never owned a stock.
      </h2>
      <div className="closing-actions">
        {/* A plain anchor: /send's policy only reports while wallets are watched, and only a full page load gives it that policy instead of this page's enforced one (V3-C98). */}
        <a className="btn btn-dark" href={sendHref({ chain, stock, amountUsd })}>
          Send them one
          <svg className="btn-arrow" viewBox="0 0 16 12" width="16" height="12" fill="none" aria-hidden="true" focusable="false">
            <path d="M1 6h13M9.5 1.5 14 6l-4.5 4.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </a>
        {/* A plain anchor: every page runs one script policy, and a full page load gives /open a fresh nonce of its own (C35, V3-C98). */}
        <a className="btn btn-dark-line" href="/open">
          I have a link
        </a>
      </div>
    </section>
  )
}
