import { useEffect, useRef, useState } from 'react'
import type { Hex } from 'viem'
import type { AskAmount } from '../../lib/approvalAsk.ts'
import type { RowState } from '../../lib/sendRun.ts'
import { rowStateText } from '../../lib/sendWords.ts'

type CopyLabel = 'Copy' | 'Copied' | 'Copy failed'

// Whichever way a copy ends, the label goes back to "Copy" after a moment so the button can be used again.
function CopyAmount({ amount }: { amount: string }) {
  const [label, setLabel] = useState<CopyLabel>('Copy')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = async () => {
    let result: CopyLabel = 'Copied'
    try {
      await navigator.clipboard.writeText(amount)
    } catch {
      // A page that is not secure has no clipboard at all, and a browser may refuse the write: both read as a failed copy.
      result = 'Copy failed'
    }
    setLabel(result)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setLabel('Copy'), 1600)
  }
  return (
    <button type="button" className="send-row-copy" aria-live="polite" onClick={() => void copy()}>
      {label}
    </button>
  )
}

// What the sender is told under a line while their wallet is asking about an approval: the exact figure to use, or,
// for a wallet that shows the whole gift as one batch, to leave alone whatever amount it lets them change.
function AskNote({ ask }: { ask: AskAmount | 'batch' }) {
  if (ask === 'batch') {
    return (
      <div className="send-row-ask">
        <p className="send-row-ask-note">Your wallet shows the steps of this gift together. If it lets you change an amount, leave it as it is.</p>
      </div>
    )
  }
  return (
    <div className="send-row-ask">
      <p className="send-row-ask-line">
        If your wallet asks how much to allow, use <strong className="send-row-ask-figure">{`${ask.amount} ${ask.symbol}`}</strong>
        {' '}
        <CopyAmount amount={ask.amount} />
      </p>
      <p className="send-row-ask-note">If it already shows an amount, leave it as it is. Less than this stops the gift, and nothing is lost.</p>
    </div>
  )
}

/**
 * The list a sender watches while a gift is made: one line per thing their wallet or the chain has to do, in
 * order, each saying where it stands. A line that reached the chain links to it. The caller says what each line
 * is called, because Base and BNB Chain have different lines. `ask` says what to tell the sender about a line
 * whose wallet is open: an amount to use, the note for a batch, or nothing.
 */
export function SendSheet<Row extends Readonly<{ id: string; state: RowState; hash: Hex | null }>>({
  rows,
  label,
  chain,
  explorerTx,
  ask,
}: {
  rows: readonly Row[]
  label: (row: Row) => string
  chain: string
  explorerTx: string | undefined
  ask?: (row: Row) => AskAmount | 'batch' | null
}) {
  return (
    <ol className="send-sheet" aria-label="Making the gift">
      {rows.map((row, index) => {
        const asked = row.state === 'in_wallet' && ask !== undefined ? ask(row) : null
        return (
          <li className="send-row" data-state={row.state} key={row.id}>
            <span className="send-row-mark" aria-hidden="true">
              {row.state === 'done' ? (
                <svg viewBox="0 0 16 16" width="14" height="14">
                  <path d="M3 8.5l3.2 3.2L13 4.8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : (
                index + 1
              )}
            </span>
            <span className="send-row-label">{label(row)}</span>
            <span className="send-row-state" role={row.state === 'in_wallet' || row.state === 'confirming' || row.state === 'working' ? 'status' : undefined}>
              {rowStateText(row.state, chain)}
              {row.hash !== null && explorerTx !== undefined ? (
                <>
                  {' '}
                  <a href={`${explorerTx}${row.hash}`} target="_blank" rel="noreferrer">
                    See it
                  </a>
                </>
              ) : null}
            </span>
            {asked === null ? null : <AskNote ask={asked} />}
          </li>
        )
      })}
    </ol>
  )
}
