import { Desk } from '@/components/claim/Desk.tsx'
import { ClaimGift } from '@/components/gift/GiftStage.tsx'
import { PageShell } from '@/components/site/PageShell.tsx'
import '@/components/claim/claim.css'

// The sealed gift beside the words, as on every gift page, with no figure: there is no gift behind this address.
const NO_GIFT_CERTIFICATE = { figure: { state: 'error' }, holding: 'TOKENIZED SHARES', worth: null, heldOn: 'A PUBLIC CHAIN' } as const

/** Every address that leads nowhere: a mistyped page, a gift link with no gift number, a chain Moi does not know. */
export default function NotFound() {
  return (
    <PageShell>
      <Desk kicker="Not here" gift={<ClaimGift step="sealed" certificate={NO_GIFT_CERTIFICATE} />}>
        <h1 className="desk-title" id="gift-title">
          This page does not exist.
        </h1>
        <p className="desk-alert">The link may be old or mistyped. If someone sent you a gift, paste the whole link and Moi opens it.</p>
        <div className="desk-actions">
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- A plain anchor on purpose: /open runs under the gift page policy, which it only gets from a full page load (C35). */}
          <a className="btn btn-gold desk-action" href="/open">
            Open a gift
          </a>
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- A plain anchor on purpose, as on the gift pages: leaving a page that may have been a gift page is a full page load (C35). */}
          <a className="btn btn-line desk-action" href="/">
            Go home
          </a>
        </div>
      </Desk>
    </PageShell>
  )
}
