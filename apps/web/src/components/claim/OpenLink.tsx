'use client'

import { useRouter } from 'next/navigation'
import { useState, type ClipboardEvent, type FormEvent } from 'react'
import { ClaimGift } from '@/components/gift/GiftStage.tsx'
import { VMark } from '@/components/gift/VMark.tsx'
import { giftCertificate } from '@/lib/giftFigures.ts'
import { readPastedLink, type PastedLink } from '@/lib/giftLink.ts'
import './claim.css'

// Moi's first gifts, on BNB Chain, still open on the site that made them. This app opens them itself once the
// BNB Chain flow has moved in; until then it sends their holder there, key and all, and the key stays in the
// part of the address no server sees.
const FIRST_LINKS_HOME = 'https://moi-gift.vercel.app'

const PROBLEMS: Record<Extract<PastedLink, { kind: 'problem' }>['problem'], string> = {
  empty: 'Paste the link first.',
  not_a_link: 'That does not look like a link. Copy the whole link from the message it came in and paste it here.',
  not_a_gift: 'That link is not a Moi gift. A gift link has /g/ in it, then the gift, then a # and a long key.',
  no_key: 'The link is missing its key, the part after the #. Copy the whole link again, right to the end.',
  bad_key: 'The key after the # is not complete. Part of the link was cut off: copy it again, right to the end.',
}

/** The "I have a link" page: paste a gift link, and land on that gift's own page. */
export function OpenLink() {
  const router = useRouter()
  const [text, setText] = useState('')
  const [read, setRead] = useState<PastedLink | null>(null)

  const open = (pasted: string) => {
    const result = readPastedLink(pasted)
    if (result.kind === 'gift') router.push(result.href)
    else setRead(result)
  }

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    open(text)
  }

  // A pasted link that reads cleanly opens at once: nobody should have to find a button after pasting.
  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text')
    if (readPastedLink(pasted).kind !== 'gift') return
    event.preventDefault()
    setText(pasted.trim())
    open(pasted)
  }

  return (
    <section className="desk" aria-labelledby="open-title">
      <div className="desk-copy">
        <p className="desk-kicker">
          <VMark width={14} />
          Open a gift
        </p>
        <h1 className="desk-title" id="open-title">
          Paste your link.
        </h1>
        <p className="desk-text">The whole link someone sent you, right to the end. The part after the # is the key that opens the gift.</p>
        <form className="open-form" onSubmit={onSubmit} noValidate>
          <label className="sr-only" htmlFor="open-link">
            Your gift link
          </label>
          <input
            id="open-link"
            className="open-input"
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Paste it here"
            value={text}
            aria-describedby="open-said"
            onChange={(event) => {
              setText(event.target.value)
              setRead(null)
            }}
            onPaste={onPaste}
          />
          <button type="submit" className="btn btn-gold">
            Open it
          </button>
        </form>
        <div className="open-said" id="open-said" role="status">
          {read?.kind === 'problem' ? <p className="desk-alert">{PROBLEMS[read.problem]}</p> : null}
          {read?.kind === 'first' ? (
            <div className="desk-alert desk-alert-calm">
              <p>This is one of Moi&rsquo;s first gifts, on BNB Chain. It opens on the site that made it.</p>
              <a className="btn btn-small btn-gold" href={`${FIRST_LINKS_HOME}/g/${read.giftId}#${read.key}`} rel="noreferrer">
                Open it there
              </a>
            </div>
          ) : null}
        </div>
      </div>
      <div className="desk-gift">
        <ClaimGift step="sealed" certificate={giftCertificate(undefined, 1, true)} />
      </div>
    </section>
  )
}
