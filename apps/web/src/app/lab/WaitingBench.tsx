'use client'

import { useEffect, useState } from 'react'
import { OpeningGift } from '@/components/claim/OpeningGift.tsx'
import type { CertificateProps } from '@/components/gift/Certificate.tsx'
import { ClaimGift } from '@/components/gift/GiftStage.tsx'
import { VMark } from '@/components/gift/VMark.tsx'
import { readGiftSnapshot } from '@/lib/giftRead.ts'
import { sharesText, tokenLabel } from '@/lib/giftView.ts'
import '@/components/claim/claim.css'

// A real gift on Base Sepolia, read live, so the certificate on this bench shows what a real one shows.
const SHOWN_GIFT = { chainId: 84532, giftId: 262n } as const

const STAGES = ['sealed', 'sending', 'confirming', 'open'] as const
type Stage = (typeof STAGES)[number]

const LABELS: Record<Stage, string> = { sealed: 'Before', sending: 'Sending', confirming: 'Confirming', open: 'Opened' }

/**
 * Lab only: the moments of opening a gift, one button each, without spending a gift to see them. It shows the
 * very parts the gift page shows, driven by hand instead of by a claim.
 */
export function WaitingBench() {
  const [stage, setStage] = useState<Stage>('sealed')
  const [certificate, setCertificate] = useState<CertificateProps>({ figure: { state: 'loading' }, holding: 'TOKENIZED SHARES', worth: null, heldOn: 'BASE' })

  useEffect(() => {
    let live = true
    void readGiftSnapshot(SHOWN_GIFT).then((read) => {
      if (!live || read.kind !== 'gift') return
      const { sharesPerSlot, token } = read.snapshot
      setCertificate({
        figure: sharesPerSlot !== null && token.decimals !== null ? { state: 'ready', text: sharesText(sharesPerSlot, token.decimals) } : { state: 'error' },
        holding: `TOKENIZED SHARES OF ${tokenLabel(token.name, token.symbol).toUpperCase()}`,
        worth: null,
        heldOn: 'BASE',
      })
    })
    return () => {
      live = false
    }
  }, [])

  const busy = stage === 'sending' || stage === 'confirming'

  return (
    <>
      <section className="desk" aria-labelledby="gift-title">
        <div className="desk-copy">
          <p className="desk-kicker">
            <VMark width={14} />
            {stage === 'open' ? 'Your gift' : 'A gift for you'}
          </p>
          {busy ? (
            <OpeningGift phase={stage} />
          ) : (
            <h1 className="desk-title" id="gift-title">
              {stage === 'open' ? 'It’s yours.' : 'Before the button is pressed.'}
            </h1>
          )}
        </div>
        <div className="desk-gift">
          <ClaimGift step={stage === 'open' ? 'open' : busy ? 'opening' : 'sealed'} certificate={certificate} />
        </div>
      </section>
      <div className="bench-row" role="group" aria-label="Stage of the claim">
        {STAGES.map((entry) => (
          <button type="button" className={entry === stage ? 'btn btn-small btn-ink' : 'btn btn-small btn-dark-line'} key={entry} onClick={() => setStage(entry)}>
            {LABELS[entry]}
          </button>
        ))}
      </div>
    </>
  )
}
