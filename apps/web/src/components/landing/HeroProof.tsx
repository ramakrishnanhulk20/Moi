'use client'

import Link from 'next/link'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { fetchProof, type ProofFeed } from '@/lib/proofFeed.ts'

// The line enters after the two buttons, in the same rise as the rest of the copy. Hero.tsx's own queue helper is
// not exported, so the place is written out here: 5 is the one after the buttons' 4.
const place = { '--turn': 5 } as CSSProperties

// The box rises over 600ms, so the count waits for that, then runs for 900ms.
const WAIT_MS = 600
const COUNT_MS = 900

// The page's --ease-out, cubic-bezier(0.16, 1, 0.3, 1). A number being counted has no CSS to ease it, so the same
// curve is worked out here: find where along the curve the time is, then read the height at that point.
const [EASE_X1, EASE_Y1, EASE_X2, EASE_Y2] = [0.16, 1, 0.3, 1]

const along = (first: number, second: number, spot: number) =>
  3 * first * (1 - spot) ** 2 * spot + 3 * second * (1 - spot) * spot ** 2 + spot ** 3

function easeOut(time: number): number {
  let low = 0
  let high = 1
  for (let step = 0; step < 24; step += 1) {
    const middle = (low + high) / 2
    if (along(EASE_X1, EASE_X2, middle) < time) low = middle
    else high = middle
  }
  return along(EASE_Y1, EASE_Y2, (low + high) / 2)
}

const format = (people: number) => people.toLocaleString('en-US')

/**
 * Under the buttons: how many people hold a stock because someone sent it to them, read live from the chains, with
 * a link to how that is counted. Nothing shows if the count cannot be read, and never a made-up number.
 */
export function HeroProof() {
  const [feed, setFeed] = useState<ProofFeed>({ state: 'loading' })
  const figure = useRef<HTMLSpanElement>(null)
  const mountedAt = useRef(0)

  useEffect(() => {
    let live = true
    mountedAt.current = performance.now()
    void fetchProof().then((next) => {
      if (live) setFeed(next)
    })
    return () => {
      live = false
    }
  }, [])

  // The figure's text is written here and never by React, so the frames of the count never go through a render.
  useLayoutEffect(() => {
    const node = figure.current
    if (node === null || feed.state !== 'ready') return
    const total = feed.people
    const final = format(total)
    // The figure keeps the room its final text needs from the first frame, so the sentence beside it holds still.
    node.textContent = final
    node.style.minWidth = `${node.getBoundingClientRect().width}px`
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return

    node.textContent = '0'
    let frame = 0
    const begin = window.setTimeout(
      () => {
        const startedAt = performance.now()
        const step = (now: number) => {
          const time = Math.min(1, Math.max(0, (now - startedAt) / COUNT_MS))
          node.textContent = time < 1 ? format(Math.round(easeOut(time) * total)) : final
          if (time < 1) frame = requestAnimationFrame(step)
        }
        frame = requestAnimationFrame(step)
      },
      Math.max(0, mountedAt.current + WAIT_MS - performance.now()),
    )
    return () => {
      window.clearTimeout(begin)
      cancelAnimationFrame(frame)
      node.textContent = final
    }
  }, [feed])

  if (feed.state === 'error') return null

  // While waiting, the box holds the filled line with its words hidden and the label laid over it, so it is as tall
  // as the filled line will be at every width, wrapping included, and nothing moves when the count arrives. The same
  // root element stays through the change, so the rise is not replayed.
  if (feed.state === 'loading') {
    return (
      <div className="hero-proof hero-proof-wait rise" style={place} role="status">
        <span className="hero-proof-label" key="label">
          Counting from the chain
        </span>
        <span className="hero-proof-figure" key="stand-in">
          0
        </span>
        <Words key="words" sentence={sentenceFor(2)} />
      </div>
    )
  }

  const { people } = feed
  const sentence = sentenceFor(people)

  return (
    <div
      className={people === 0 ? 'hero-proof hero-proof-none rise' : 'hero-proof rise'}
      style={place}
      role="group"
      aria-label={people === 0 ? sentence : `${format(people)} ${sentence}`}
    >
      {people > 0 && <span className="hero-proof-figure" key="figure" aria-hidden="true" ref={figure} />}
      <Words key="words" sentence={sentence} />
    </div>
  )
}

function sentenceFor(people: number): string {
  if (people === 0) return 'Nobody yet. Be the first to send one.'
  return `${people === 1 ? 'person holds' : 'people hold'} a stock because someone sent them one through Moi.`
}

function Words({ sentence }: { sentence: string }) {
  return (
    <div className="hero-proof-words">
      <p className="hero-proof-sentence">{sentence}</p>
      <Link className="hero-proof-link" href="/proof">
        How we count
      </Link>
    </div>
  )
}
