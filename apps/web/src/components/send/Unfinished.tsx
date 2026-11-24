'use client'

import Link from 'next/link'
import { useState } from 'react'
import type { Address } from 'viem'
import type { Settled } from '@/lib/sendRecovery.ts'
import { dollarsText } from '@/lib/sendTerms.ts'
import type { MakingGift } from '@/lib/sentGifts.ts'
import { shortAddress } from '@/lib/vaults.ts'

const DAY = { day: 'numeric', month: 'long' } as const

const dayText = (seconds: number) => new Intl.DateTimeFormat(undefined, DAY).format(new Date(seconds * 1000))

function Bought({ making, tooLate, wallet, busy, onFinish, onForget }: { making: MakingGift; tooLate: boolean; wallet: Address | null; busy: boolean; onFinish: () => void; onForget: () => void }) {
  const [asking, setAsking] = useState(false)
  const rightWallet = wallet !== null && wallet.toLowerCase() === making.sender.toLowerCase()
  return (
    <li>
      <p>
        You bought {making.name} for a {dollarsText(BigInt(making.usdcIn))} gift on {dayText(making.madeAt)}, and the gift itself was never made. The stock is in your wallet.
        {tooLate ? " Too little of the gift's time is left to make it now, so the stock is yours to keep." : ''}
      </p>
      {tooLate ? null : rightWallet ? (
        <button type="button" className="btn btn-small btn-dark" disabled={busy} onClick={onFinish}>
          Finish the gift
        </button>
      ) : (
        <p className="send-unfinished-hint">Connect {shortAddress(making.sender)}, the wallet that bought it, to finish the gift.</p>
      )}
      {asking ? (
        <span className="send-unfinished-ask">
          Forget it? The stock stays in your wallet and this gift&rsquo;s key is erased.{' '}
          <button type="button" className="send-link" disabled={busy} onClick={onForget}>
            Yes, forget it
          </button>{' '}
          <button type="button" className="send-link" onClick={() => setAsking(false)}>
            Keep it
          </button>
        </span>
      ) : (
        <button type="button" className="send-link" disabled={busy} onClick={() => setAsking(true)}>
          Forget this gift
        </button>
      )}
    </li>
  )
}

/**
 * Shown when this browser holds the key of a gift whose making did not finish. Each line says what the chain
 * says about that key now, and offers the one thing that can be done about it.
 */
export function Unfinished({
  lines,
  wallet,
  busy,
  onFinish,
  onForget,
  onLook,
}: {
  lines: readonly Settled[]
  wallet: Address | null
  busy: boolean
  onFinish: (making: MakingGift) => void
  onForget: (making: MakingGift) => void
  onLook: () => void
}) {
  const shown = lines.filter((line) => line.kind !== 'gone' && line.kind !== 'quiet')
  if (shown.length === 0) return null
  const again = shown.some((line) => line.kind === 'in_flight' || line.kind === 'unreadable')
  return (
    <section className="send-unfinished" aria-label="A gift that did not finish">
      <p className="send-unfinished-title">A gift you started did not finish.</p>
      <ul role="status">
        {shown.map((line, index) => {
          if (line.kind === 'found') {
            return (
              <li key={`found-${line.giftId}`}>
                <p>
                  It did reach the chain. Gift {line.giftId.toString()} and its link are under <Link href="/sent">your gifts</Link> now.
                </p>
              </li>
            )
          }
          if (line.kind === 'bought') {
            return (
              <Bought key={line.making.claimKey} making={line.making} tooLate={line.tooLate} wallet={wallet} busy={busy} onFinish={() => onFinish(line.making)} onForget={() => onForget(line.making)} />
            )
          }
          if (line.kind === 'in_flight') {
            return (
              <li key={`flight-${index}`}>
                <p>It has not shown up on the chain yet. If your wallet did send it, it appears here by itself, with its link.</p>
              </li>
            )
          }
          return (
            <li key={`unread-${index}`}>
              <p>The chain did not answer, so Moi could not check on it. Its key is safe in this browser.</p>
            </li>
          )
        })}
      </ul>
      {again ? (
        <button type="button" className="send-link" disabled={busy} onClick={onLook}>
          Look again
        </button>
      ) : null}
    </section>
  )
}
