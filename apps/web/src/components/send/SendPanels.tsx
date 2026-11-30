import { BNB_PERMIT2_WORDS, usdtText } from '@/lib/bnbSendWords.ts'
import type { SendStopped } from '@/lib/sendRun.ts'
import { dollarsText } from '@/lib/sendTerms.ts'
import { stopWords } from '@/lib/sendWords.ts'

/** Every stock a gift can hold counts shares with this many decimal places. */
export const STOCK_DECIMALS = 8

/**
 * A gift Moi has priced and whose buyer's wallet holds enough: what it will hold at least, what it costs, and the
 * button that sends it. The figure is the least the purchase can bring, so the gift never holds less than it says.
 * The button waits for the declaration's tick, which gates Send and nothing else.
 */
export function CheckedBuy({
  name,
  total,
  people,
  sharesAtLeast,
  bnb,
  moved,
  busy,
  agreed,
  onSend,
}: {
  name: string
  /** The gift's total in dollars, in millionths. */
  total: bigint
  people: number
  sharesAtLeast: string
  bnb: boolean
  /** True when the price moved while the page was open and the gift was priced again at a smaller figure. */
  moved: boolean
  busy: boolean
  agreed: boolean
  onSend: () => void
}) {
  const pays = bnb ? usdtText(dollarsText(total)) : `${dollarsText(total)} in USDC`
  return (
    <div className="send-checked">
      <p className="send-checked-title">{moved ? 'The price moved while this page was open. This is the gift now.' : 'This gift checks out.'}</p>
      <dl>
        <div>
          <dt>The gift holds</dt>
          <dd>{people > 1 ? `at least ${sharesAtLeast} shares of ${name} for each of ${people.toLocaleString('en-US')} people` : `at least ${sharesAtLeast} shares of ${name}`}</dd>
        </div>
        <div>
          <dt>You pay</dt>
          <dd>{pays}, and the network fee if your wallet pays it</dd>
        </div>
      </dl>
      <p className="send-checked-said">
        A purchase can come out a little under the price shown, so this is the least the gift will hold. Everything the purchase buys goes into the gift.
      </p>
      <button type="button" className="btn btn-gold" disabled={busy || !agreed} onClick={onSend}>
        Send this {dollarsText(total)} gift
      </button>
      {bnb ? (
        <p className="send-checked-said">{BNB_PERMIT2_WORDS}</p>
      ) : (
        <p className="send-checked-said">
          Your wallet asks you at least twice: first a free signature that proves this wallet is yours, then the payment. The gift&rsquo;s link is made in this browser, so keep this tab
          open until the link shows.
        </p>
      )}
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

/** A new-vault gift that stopped before its link: the words for the stop, and the way back to the gift. */
export function StoppedBuy({ words, onBack }: { words: string; onBack: () => void }) {
  return (
    <div className="send-stopped" role="alert">
      <p className="send-stopped-title">That stopped.</p>
      <p>{words}</p>
      <div className="send-stopped-actions">
        <button type="button" className="send-link" onClick={onBack}>
          Back to the gift
        </button>
      </div>
    </div>
  )
}
