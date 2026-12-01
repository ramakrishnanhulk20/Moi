/** The line on a gift page that ran out, in place of its promise while the chain's keeper is not known to work. */
export const EXPIRED_BY_HAND = 'Nobody opened it in time. The sender can bring the shares back.'

/**
 * The terms under a gift's facts, on both gift pages: who may move the shares until it is opened, and what happens at
 * `when`, its expiry as the page writes it. The shares are said to return by themselves only while `keeperWorking`,
 * the gift's chain keeper having run clean in the last 48 hours; otherwise the sentence ends with the sender's own way.
 */
export function GiftTerms({ when, keeperWorking }: { when: string; keeperWorking: boolean }) {
  return (
    <p className="gift-terms">
      Until it is opened, these shares sit in Moi&rsquo;s vault on the chain, and the sender can take them back. If nobody
      opens the gift by {when}, {keeperWorking ? 'they return to the sender by themselves' : 'it runs out and the sender can bring them back'}.
    </p>
  )
}
