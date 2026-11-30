import { Rise } from '@/components/proof/Rise.tsx'
import { BREAK_GIFTS, BREAK_RECORDED, type BreakChain, type BreakRecord } from '@/lib/breakGifts.ts'
import { CHAIN_NAMES, utcDate } from './BreakResult.tsx'

const CHAINS: readonly BreakChain[] = ['base', 'bnb']

type Props = Readonly<{ records?: Readonly<Record<BreakChain, BreakRecord | null>> }>

/** The hand-backs that really happened on chain, copied from their receipts. A chain with none says so and links nothing. */
export function BreakTakeBacks({ records = BREAK_RECORDED }: Props) {
  return (
    <Rise className="proof-part" labelledBy="break-takebacks">
      <h2 className="proof-h2" id="break-takebacks">
        Real hand-backs
      </h2>
      <ul className="break-takebacks">
        {CHAINS.map((chain) => {
          const record = records[chain]
          return (
            <li className="break-takeback" key={chain}>
              <h3 className="proof-h3">{CHAIN_NAMES[chain]}</h3>
              {record === null ? (
                <p className="break-takeback-line">Not recorded yet.</p>
              ) : (
                <p className="break-takeback-line">
                  {`Gift ${record.giftId.toString()} went back to its sender on ${utcDate(record.at)}.`}{' '}
                  <a href={`${BREAK_GIFTS[chain].explorer}/tx/${record.txHash}`} target="_blank" rel="noreferrer">
                    See the transaction
                  </a>
                </p>
              )}
            </li>
          )
        })}
      </ul>
    </Rise>
  )
}
