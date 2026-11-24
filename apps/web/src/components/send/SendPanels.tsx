import { sharesText } from '@/lib/giftView.ts'
import type { SendStopped } from '@/lib/sendRun.ts'
import { dollarsText } from '@/lib/sendTerms.ts'
import { stopWords } from '@/lib/sendWords.ts'

/** Every stock a gift can hold counts shares with this many decimal places. */
export const STOCK_DECIMALS = 8

/** The token's own count of what the gift holds in all, what one person gets, and what stays with the sender. */
export type ShareCounts = Readonly<{ gift: bigint; each: bigint; change: bigint }>

/**
 * A gift the server has priced and this page has checked: what it will hold, what it costs, and the button
 * that sends it. The gift is set at the least the purchase can bring, so the figure shown is the figure sent.
 */
export function CheckedGift({
  name,
  usdcIn,
  people,
  counts,
  moved,
  busy,
  onSend,
}: {
  name: string
  usdcIn: bigint
  people: number
  counts: ShareCounts
  /** True when the gift was priced again as it was being sent and came out smaller than the sender had seen. */
  moved: boolean
  busy: boolean
  onSend: () => void
}) {
  const shares = (units: bigint) => sharesText(units, STOCK_DECIMALS)
  return (
    <div className="send-checked">
      <p className="send-checked-title">{moved ? 'The price moved while this page was open. This is the gift now.' : 'This gift checks out.'}</p>
      <dl>
        <div>
          <dt>The gift holds</dt>
          <dd>{people > 1 ? `${shares(counts.each)} shares of ${name} for each of ${people.toLocaleString('en-US')} people` : `${shares(counts.gift)} shares of ${name}`}</dd>
        </div>
        <div>
          <dt>You pay</dt>
          <dd>{dollarsText(usdcIn)} in USDC, and the network fee</dd>
        </div>
        <div>
          <dt>Your wallet keeps</dt>
          <dd>about {shares(counts.change)} shares, as change</dd>
        </div>
      </dl>
      <p className="send-checked-said">
        A purchase can come out a little under its quote. So the gift is set at the amount that is certain, and whatever is bought above that stays in your wallet.
      </p>
      <button type="button" className="btn btn-gold" disabled={busy} onClick={onSend}>
        Send this {dollarsText(usdcIn)} gift
      </button>
      <p className="send-checked-said">Your wallet asks you to confirm. The gift&rsquo;s link is made in this browser, so keep this tab open until the link shows.</p>
    </div>
  )
}

/** A gift that stopped partway: what happened, what the sender holds now, and the one thing to do next. */
export function StoppedGift({ stop, name, feeCoin, onFinish, onBack }: { stop: SendStopped; name: string; feeCoin: string; onFinish: () => void; onBack: () => void }) {
  const words = stopWords(stop, name, feeCoin)
  const canFinish = stop.holding === 'stock' && stop.reason !== 'wrong_wallet'
  return (
    <div className="send-stopped" role="alert">
      <p className="send-stopped-title">That stopped.</p>
      <p>{words.happened}</p>
      {words.holding === '' ? null : <p>{words.holding}</p>}
      <div className="send-stopped-actions">
        {canFinish ? (
          <button type="button" className="btn btn-dark" onClick={onFinish}>
            Finish the gift
          </button>
        ) : null}
        <button type="button" className="send-link" onClick={onBack}>
          {stop.holding === 'stock' ? 'Leave it for now' : 'Back to the gift'}
        </button>
      </div>
    </div>
  )
}
