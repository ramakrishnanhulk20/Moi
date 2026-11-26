import type { Hex } from 'viem'
import type { RowState } from '@/lib/sendRun.ts'
import { rowStateText } from '@/lib/sendWords.ts'

/**
 * The list a sender watches while a gift is made: one line per thing their wallet or the chain has to do, in
 * order, each saying where it stands. A line that reached the chain links to it. The caller says what each line
 * is called, because Base and BNB Chain have different lines.
 */
export function SendSheet<Row extends Readonly<{ id: string; state: RowState; hash: Hex | null }>>({
  rows,
  label,
  chain,
  explorerTx,
}: {
  rows: readonly Row[]
  label: (row: Row) => string
  chain: string
  explorerTx: string | undefined
}) {
  return (
    <ol className="send-sheet" aria-label="Making the gift">
      {rows.map((row, index) => (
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
        </li>
      ))}
    </ol>
  )
}
