'use client'

import { useEffect, useState } from 'react'

/** Where a claim is while the person waits: Moi is sending it, or the chain is confirming it. */
export type OpeningPhase = 'sending' | 'confirming'

const SAID: Record<OpeningPhase, string> = {
  sending: 'Opening your gift. Moi is sending it to your wallet. This can take up to two minutes. Keep this page open.',
  confirming: 'Your gift has been sent. Waiting for the chain to confirm it.',
}

function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/**
 * What the gift page shows while a claim is on its way. People do not read a line of small print under a
 * button, so the wait takes over the page: a headline, a bar that keeps moving, the two real steps with the
 * current one spinning, and a clock that counts up. Nothing here guesses how far along the claim is: the bar
 * has no end, and a step is ticked only when the page has heard it happened.
 */
export function OpeningGift({ phase }: { phase: OpeningPhase }) {
  const [seconds, setSeconds] = useState(0)

  useEffect(() => {
    const started = Date.now()
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [])

  return (
    <div className="opening">
      <h1 className="desk-title" id="gift-title">
        Opening your gift
        <span className="opening-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      </h1>
      <div className="opening-bar" aria-hidden="true">
        <span />
      </div>
      <ol className="opening-steps" aria-hidden="true">
        <li data-state={phase === 'sending' ? 'now' : 'done'}>Moi is sending it to your wallet</li>
        <li data-state={phase === 'confirming' ? 'now' : 'next'}>The chain confirms it</li>
      </ol>
      <p className="opening-clock" aria-hidden="true">
        <span className="opening-seconds">{clock(seconds)}</span>
        Up to two minutes. Keep this page open.
      </p>
      {/* The clock ticks every second, so it stays out of what a screen reader announces: this line changes only with the step. */}
      <p className="sr-only" role="status">
        {SAID[phase]}
      </p>
    </div>
  )
}
