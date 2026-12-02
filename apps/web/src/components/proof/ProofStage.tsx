'use client'

import { useLayoutEffect, useRef } from 'react'
import { stillCounting } from '@/lib/proofBehind.ts'
import { type ProofCount, vaultName } from '@/lib/proofDetailsFeed.ts'
import { useRise } from './useRise.ts'

const COUNT_MS = 1100

// The page's --ease-out, cubic-bezier(0.16, 1, 0.3, 1). A number being counted has no CSS to ease it, so the same
// curve is worked out here: find where along the curve the time is, then read the height at that point.
const [EASE_X1, EASE_Y1, EASE_X2, EASE_Y2] = [0.16, 1, 0.3, 1]

const along = (first: number, second: number, spot: number) => 3 * first * (1 - spot) ** 2 * spot + 3 * second * (1 - spot) * spot ** 2 + spot ** 3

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

const format = (value: number) => value.toLocaleString('en-US')
const peopleText = (value: number) => `${format(value)} ${value === 1 ? 'person' : 'people'}`
const giftsText = (value: number) => `${format(value)} ${value === 1 ? 'gift' : 'gifts'} opened`

/**
 * The number, in a wine card: how many people got a stock because someone sent it to them, counted up once as
 * the card arrives, with each vault's part and the people the team's own gifts reached.
 */
export function ProofStage({ count }: { count: ProofCount }) {
  const [card, seen] = useRise<HTMLDivElement>()
  const figure = useRef<HTMLSpanElement>(null)
  const { people, peopleFromTeamGifts, chains } = count
  // The two parts come from the total, not from adding the vault lines: one person reached in two vaults is one.
  const fromOthers = people - peopleFromTeamGifts
  const behind = chains.filter(stillCounting)
  const sentence = people === 0 ? 'Nobody yet.' : `${people === 1 ? 'person got' : 'people got'} a stock because someone sent them one through Moi.`

  // The figure's text is written here and never by React, so the frames of the count never go through a render.
  // The count starts when the card arrives, so it is never spent while the card is still invisible.
  useLayoutEffect(() => {
    const node = figure.current
    if (node === null) return
    const final = format(people)
    node.textContent = final
    if (!seen || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return

    node.textContent = '0'
    const startedAt = performance.now()
    let frame = 0
    const step = (now: number) => {
      const time = Math.min(1, Math.max(0, (now - startedAt) / COUNT_MS))
      node.textContent = time < 1 ? format(Math.round(easeOut(time) * people)) : final
      if (time < 1) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => {
      cancelAnimationFrame(frame)
      node.textContent = final
    }
  }, [people, seen])

  return (
    <div className="proof-stage proof-rise" data-seen={seen} ref={card}>
      <div role="group" aria-label={people === 0 ? sentence : `${format(people)} ${sentence}`}>
        {people > 0 ? <span className="proof-figure" aria-hidden="true" ref={figure} /> : null}
        <p className="proof-sentence">{sentence}</p>
      </div>

      <dl className="proof-facts">
        {chains.map((line) => (
          <div key={`${line.chainId}:${line.vault}`}>
            <dt>{vaultName(line.chainId, line.vault)}</dt>
            <dd>
              {peopleText(line.people)}, {giftsText(line.claims)}
            </dd>
          </div>
        ))}
        <div>
          <dt>From the team&rsquo;s gifts</dt>
          <dd>{peopleText(peopleFromTeamGifts)}</dd>
        </div>
        <div>
          <dt>From other senders</dt>
          <dd>{peopleText(fromOthers)}</dd>
        </div>
      </dl>

      {behind.map((line) => (
        <p className="proof-counting" key={`${line.chainId}:${line.vault}`}>
          Still counting on {vaultName(line.chainId, line.vault)}: read up to block {line.scannedTo} of {line.latest}.
        </p>
      ))}
    </div>
  )
}
