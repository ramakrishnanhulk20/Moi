'use client'

import type { Hex } from 'viem'
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { VAULTS, shortAddress } from '@/lib/vaults.ts'
import { useMinute, useSeen } from './useSeen.ts'

// How long a gift may wait: the choices the card offers, inside the vault's own range of one hour to 90 days.
const WAITS = Object.freeze([
  { label: '1 day', hours: 24 },
  { label: '7 days', hours: 24 * 7 },
  { label: '30 days', hours: 24 * 30 },
  { label: '90 days', hours: 24 * 90 },
] as const)

const RETURN_DATE = { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' } as const
const NOTE_MAX_LETTERS = 120
const SEAL_PAUSE_MS = 140

function Guard({ place, children }: { place: number; children: ReactNode }) {
  const [element, seen] = useSeen<HTMLElement>()
  return (
    <article className="guard reveal" data-seen={seen ? 'true' : 'false'} style={{ '--turn': place } as CSSProperties} ref={element}>
      {children}
    </article>
  )
}

function ReturnCard() {
  const [hours, setHours] = useState<number>(WAITS[1].hours)
  const now = useMinute()
  const back = now === null ? null : new Intl.DateTimeFormat(undefined, RETURN_DATE).format(new Date(now + hours * 3_600_000))

  return (
    <Guard place={0}>
      <div className="guard-ui">
        <fieldset className="guard-waits">
          <legend className="guard-label">If you sent a gift now and let it wait</legend>
          {WAITS.map((wait) => (
            <label className="guard-chip" key={wait.hours}>
              <input type="radio" name="wait" value={wait.hours} checked={hours === wait.hours} onChange={() => setHours(wait.hours)} />
              <span>{wait.label}</span>
            </label>
          ))}
        </fieldset>
        <p className="guard-answer" aria-live="polite">
          <span className="guard-label">Unopened, it could only go back to you from</span>
          <span className="guard-date">{back ?? ' '}</span>
        </p>
      </div>
      <h3 className="guard-title">Never opened? It comes back.</h3>
      <p className="guard-text">
        You choose how long a gift waits, from one hour to 90 days. After that the shares can only go back to the
        wallet that sent them.
      </p>
    </Guard>
  )
}

function VaultCard() {
  return (
    <Guard place={1}>
      <div className="guard-ui">
        <p className="guard-label">Where gifts wait</p>
        <ul className="guard-vaults">
          {VAULTS.map((vault) => (
            <li key={vault.chainId}>
              <p className="guard-vault-name">
                {vault.chain}
                <span className="guard-vault-state" data-live={vault.live ? 'true' : 'false'}>
                  {vault.live ? 'Live' : 'In testing'}
                </span>
              </p>
              <p className="guard-vault-where">
                {vault.network}
                {' · '}
                <a href={vault.explorer} target="_blank" rel="noreferrer">
                  {shortAddress(vault.address)}
                </a>
              </p>
              <p className="guard-vault-proof">
                <a href={vault.source} target="_blank" rel="noreferrer">
                  Read its verified code
                </a>
              </p>
            </li>
          ))}
        </ul>
      </div>
      <h3 className="guard-title">Moi cannot move your gift.</h3>
      <p className="guard-text">
        A gift waits in a vault, a small program on the chain. It pays out to whoever opens the link, or back to
        you. It has no upgrade switch, and its code is public.
      </p>
    </Guard>
  )
}

function randomKey(): Hex {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

function NoteCard() {
  const [text, setText] = useState('')
  const [sealed, setSealed] = useState<string | null>(null)
  const key = useRef<Hex | null>(null)

  // The same code that seals a real gift's note runs here, with a key made for this visit and thrown away.
  useEffect(() => {
    let live = true
    const timer = window.setTimeout(async () => {
      const { sealNote } = await import('@moi/base/note')
      const vault = VAULTS.find((entry) => entry.chain === 'Base')
      if (vault === undefined) return
      key.current ??= randomKey()
      try {
        const result = await sealNote(text, key.current, { chainId: vault.chainId, vault: vault.address })
        if (live) setSealed(result.ok && result.note !== '0x' ? result.note : null)
      } catch {
        // One key in 2^128 is unusable. The next keystroke draws a new one.
        key.current = null
        if (live) setSealed(null)
      }
    }, SEAL_PAUSE_MS)
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [text])

  return (
    <Guard place={2}>
      <div className="guard-ui">
        <label className="guard-label" htmlFor="guard-note">
          Write a few words
        </label>
        <input
          id="guard-note"
          className="guard-note"
          type="text"
          value={text}
          maxLength={NOTE_MAX_LETTERS}
          placeholder="Happy birthday, Anna."
          autoComplete="off"
          onChange={(event) => setText(event.target.value)}
        />
        <p className="guard-label guard-label-second">What the chain would store</p>
        <p className="guard-sealed" aria-live="polite">
          {sealed ?? 'Type above and watch it turn to noise.'}
        </p>
      </div>
      <h3 className="guard-title">A note only they can read.</h3>
      <p className="guard-text">
        A note to one friend is locked on your device with the key inside the link. On the chain it is noise.
        Only someone holding the link can read it.
      </p>
    </Guard>
  )
}

/** The dark band: what protects a gift while it waits. Each card holds a working piece of that protection. */
export function Safeguards() {
  return (
    <section className="guards" id="safe" aria-labelledby="guards-title">
      <div className="guards-head">
        <h2 className="guards-title" id="guards-title">
          Safe until it is opened.
        </h2>
        <p className="guards-note">A gift waits on the chain until your friend opens it. This is what protects it while it waits.</p>
      </div>
      <div className="guards-row">
        <ReturnCard />
        <VaultCard />
        <NoteCard />
      </div>
    </section>
  )
}
