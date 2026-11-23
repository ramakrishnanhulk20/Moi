'use client'

import { useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { DEFAULT_PICK, HEADLINE_FACES, LABEL_FACES, LOOKS, TEXT_FACES, type Face, type FontPick } from './fonts.ts'
import './font-bench.css'

const STORE_KEY = 'moi-lab-fonts'

// The pick is kept in the browser, so a reload shows the same faces. A browser that refuses storage keeps it
// in `held` for the visit instead.
let held: string | null = null
const watchers = new Set<() => void>()

function watch(notify: () => void): () => void {
  watchers.add(notify)
  window.addEventListener('storage', notify)
  return () => {
    watchers.delete(notify)
    window.removeEventListener('storage', notify)
  }
}

function stored(): string | null {
  try {
    return window.localStorage.getItem(STORE_KEY) ?? held
  } catch {
    return held
  }
}

function keep(pick: FontPick): void {
  held = JSON.stringify(pick)
  try {
    window.localStorage.setItem(STORE_KEY, held)
  } catch {
    // Storage is blocked: `held` carries the pick until the page is closed.
  }
  for (const notify of watchers) notify()
}

function has(faces: readonly Face[], id: unknown): id is string {
  return typeof id === 'string' && faces.some((face) => face.id === id)
}

// Whatever sits in storage may be old or hand-edited, so a pick that names a face the bench does not have falls
// back to the page's own three.
function readPick(text: string | null): FontPick {
  if (text === null) return DEFAULT_PICK
  try {
    const value = JSON.parse(text) as { headline?: unknown; text?: unknown; labels?: unknown } | null
    if (value !== null && typeof value === 'object' && has(HEADLINE_FACES, value.headline) && has(TEXT_FACES, value.text) && has(LABEL_FACES, value.labels)) {
      return { headline: value.headline, text: value.text, labels: value.labels }
    }
  } catch {
    // Not JSON: treated like no pick at all.
  }
  return DEFAULT_PICK
}

function faceOf<Kind extends Face>(faces: readonly Kind[], id: string): Kind {
  const face = faces.find((entry) => entry.id === id)
  if (face === undefined) throw new Error(`The font bench has no face called ${id}.`)
  return face
}

const samePick = (a: FontPick, b: FontPick) => a.headline === b.headline && a.text === b.text && a.labels === b.labels

/**
 * Lab only: a panel for trying typefaces on the page it wraps. It sets the page's three font families, and how
 * the headline face is set, on a wrapper, so everything inside follows, the certificate in the gift included.
 */
export function FontBench({ children }: { children: ReactNode }) {
  const pick = readPick(useSyncExternalStore(watch, stored, () => null))
  const [open, setOpen] = useState(true)
  const headline = faceOf(HEADLINE_FACES, pick.headline)
  const text = faceOf(TEXT_FACES, pick.text)
  const labels = faceOf(LABEL_FACES, pick.labels)
  const look = LOOKS.find((entry) => samePick(entry.pick, pick))

  const page = {
    '--font-display': headline.family,
    '--font-body': text.family,
    '--font-mono': labels.family,
    '--display-weight': String(headline.weight),
    '--display-tracking': headline.tracking,
    '--display-scale': String(headline.scale),
    '--accent-style': headline.accent,
    fontFamily: 'var(--font-body)',
  } as CSSProperties

  return (
    <div style={page}>
      {children}
      <aside className="font-bench" aria-label="Font bench">
        <button type="button" className="font-bench-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="font-bench-word">Fonts</span>
          <span className="font-bench-current">{look?.name ?? 'Your own mix'}</span>
          <span className="font-bench-chevron" aria-hidden="true" />
        </button>
        {open ? (
          <div className="font-bench-body">
            <p className="font-bench-note">Lab only. Pick a look and the whole page changes, the certificate too.</p>
            <ul className="font-bench-looks">
              {LOOKS.map((entry) => {
                const face = faceOf(HEADLINE_FACES, entry.pick.headline)
                return (
                  <li key={entry.id}>
                    <button type="button" className="font-bench-look" aria-pressed={entry === look} onClick={() => keep(entry.pick)}>
                      <span className="font-bench-look-name" style={{ fontFamily: face.family, fontWeight: face.weight }}>
                        {entry.name}
                      </span>
                      <span className="font-bench-look-from">{entry.from}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
            <p className="font-bench-heading">Or mix your own</p>
            <div className="font-bench-mix">
              <label>
                Headline
                <select value={pick.headline} onChange={(event) => keep({ ...pick, headline: event.target.value })}>
                  {HEADLINE_FACES.map((face) => (
                    <option key={face.id} value={face.id}>
                      {face.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Text
                <select value={pick.text} onChange={(event) => keep({ ...pick, text: event.target.value })}>
                  {TEXT_FACES.map((face) => (
                    <option key={face.id} value={face.id}>
                      {face.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Labels
                <select value={pick.labels} onChange={(event) => keep({ ...pick, labels: event.target.value })}>
                  {LABEL_FACES.map((face) => (
                    <option key={face.id} value={face.id}>
                      {face.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="font-bench-now">
              Showing: {headline.name} · {text.name} · {labels.name}
            </p>
          </div>
        ) : null}
      </aside>
    </div>
  )
}
