'use client'

import Link from 'next/link'
import { useState } from 'react'
import type { Address } from 'viem'
import type { BnbRecovery } from '@/lib/bnbSendRun.ts'
import { BNB_CHAIN_NAME, BNB_FINISH_WRAP_WORDS, BNB_RECOVERY_WORDS } from '@/lib/bnbSendWords.ts'
import type { Settled } from '@/lib/sendRecovery.ts'
import type { RowState } from '@/lib/sendRun.ts'
import { dollarsText } from '@/lib/sendTerms.ts'
import { rowStateText } from '@/lib/sendWords.ts'
import type { MakingGift, SentGift } from '@/lib/sentGifts.ts'
import { shortAddress } from '@/lib/vaults.ts'

const DAY = { day: 'numeric', month: 'long' } as const

const dayText = (seconds: number) => new Intl.DateTimeFormat(undefined, DAY).format(new Date(seconds * 1000))

/** A saved BNB Chain key and what the chain says about it. `sent` is the gift's record on the sent list, when it has one. */
export type BnbLine = Readonly<{ kind: 'bnb'; making: MakingGift; result: BnbRecovery; sent: SentGift | null }>

/** What one saved key came to: Base's answer, or BNB Chain's. */
export type UnfinishedLine = Settled | BnbLine

/** Where the gift wrap of one found gift has got to. `row` is null while none is being paid. */
export type WrapProgress = Readonly<{ row: RowState | null; done: boolean; message: string | null }>

// A BNB line the sender can look at again: the chain was silent, or the gift could still land.
const bnbLooksAgain = (line: BnbLine): boolean => line.result.kind === 'in_flight' || line.result.kind === 'unreadable' || (line.result.kind === 'found' && line.sent === null)

function BnbItem({ line, wrap, busy, onWrap }: { line: BnbLine; wrap: WrapProgress | undefined; busy: boolean; onWrap: (sent: SentGift) => void }) {
  const { result, sent } = line
  // A found gift whose record the browser would not keep has no link under your gifts, so it reads as a chain that did not answer.
  if (result.kind !== 'found' || sent === null) return <p>{BNB_RECOVERY_WORDS[result.kind === 'found' ? 'unreadable' : result.kind]}</p>
  const wrapped = sent.wrapped === true || wrap?.done === true
  return (
    <>
      <p>
        It did reach the chain. Gift {result.giftId.toString()} and its link are under <Link href="/sent">your gifts</Link> now.
      </p>
      {wrapped ? null : (
        <button type="button" className="btn btn-small btn-dark" disabled={busy || (wrap?.row ?? null) !== null} onClick={() => onWrap(sent)}>
          {BNB_FINISH_WRAP_WORDS}
        </button>
      )}
      {wrap?.message === undefined || wrap.message === null || wrapped ? null : <p className="send-unfinished-hint">{wrap.message}</p>}
      {wrap?.row === undefined || wrap.row === null ? null : <p className="send-unfinished-hint">{rowStateText(wrap.row, BNB_CHAIN_NAME)}</p>}
    </>
  )
}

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
  wraps,
  onFinish,
  onForget,
  onLook,
  onWrap,
}: {
  lines: readonly UnfinishedLine[]
  wallet: Address | null
  busy: boolean
  /** The gift wrap of each found BNB Chain gift, by gift number. */
  wraps: Readonly<Record<string, WrapProgress>>
  onFinish: (making: MakingGift) => void
  onForget: (making: MakingGift) => void
  onLook: () => void
  onWrap: (sent: SentGift) => void
}) {
  // BNB Chain's answers are all worded for the sender, so none is left out. Base's quiet and gone ones say nothing.
  const shown = lines.filter((line) => line.kind === 'bnb' || (line.kind !== 'gone' && line.kind !== 'quiet'))
  if (shown.length === 0) return null
  const again = shown.some((line) => (line.kind === 'bnb' ? bnbLooksAgain(line) : line.kind === 'in_flight' || line.kind === 'unreadable'))
  return (
    <section className="send-unfinished" aria-label="A gift that did not finish">
      <p className="send-unfinished-title">A gift you started did not finish.</p>
      <ul role="status">
        {shown.map((line, index) => {
          if (line.kind === 'bnb') {
            return (
              <li key={`bnb-${line.making.claimKey}`}>
                <BnbItem line={line} wrap={line.sent === null ? undefined : wraps[line.sent.giftId]} busy={busy} onWrap={onWrap} />
              </li>
            )
          }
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
