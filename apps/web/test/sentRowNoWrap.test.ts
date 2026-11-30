// Not covered here: a click, the wallet that takes a gift back, or how the row looks in a browser. These tests draw a
// BNB Chain row with a static render, from a record stored the way the old pages wrote it, and prove that no gift wrap
// is mentioned or offered on it, while the lines that stay (the facts, the wait, the take-back) still show. They also
// prove that the gift's label sits in the row's name line, as visible text, with a style rule that lets a long one
// break instead of pushing the row's buttons sideways.
import { readFileSync } from 'node:fs'
import type { Gift as BnbGift } from '@moi/bnb/vault'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getAddress } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SentRow } from '../src/components/sent/SentRow.tsx'
import { BNB_VAULT } from '../src/lib/bnbChain.ts'
import { listSent, type SentGift } from '../src/lib/sentGifts.ts'
import type { ChainReading } from '../src/lib/sentRead.ts'

// Vitest here has no "@/" alias, so each module the row imports that way is handed the real file by its own path.
vi.mock('@/lib/bnbChain.ts', () => import('../src/lib/bnbChain.ts'))
vi.mock('@/lib/bnbLink.ts', () => import('../src/lib/bnbLink.ts'))
vi.mock('@/lib/claimRequest.ts', () => import('../src/lib/claimRequest.ts'))
vi.mock('@/lib/claimWords.ts', () => import('../src/lib/claimWords.ts'))
vi.mock('@/lib/giftView.ts', () => import('../src/lib/giftView.ts'))
vi.mock('@/lib/sendChain.ts', () => import('../src/lib/sendChain.ts'))
vi.mock('@/lib/sendPorts.ts', () => import('../src/lib/sendPorts.ts'))
vi.mock('@/lib/sendTerms.ts', () => import('../src/lib/sendTerms.ts'))
vi.mock('@/lib/sentGifts.ts', () => import('../src/lib/sentGifts.ts'))
vi.mock('@/lib/sentWords.ts', () => import('../src/lib/sentWords.ts'))
vi.mock('@/lib/takeBack.ts', () => import('../src/lib/takeBack.ts'))
vi.mock('@/lib/vaults.ts', () => import('../src/lib/vaults.ts'))

const SENDER = getAddress('0x96e854abddc5c618ca843956d1303017b586ab75')
const STOCK = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const KEY = `0x${'a1'.repeat(32)}`
const NOW = 1_800_000_000n
const EXPIRY = 1_802_592_000n

function fakeStorage() {
  const held = new Map<string, string>()
  return {
    held,
    getItem: (name: string) => held.get(name) ?? null,
    setItem: (name: string, value: string) => void held.set(name, value),
    removeItem: (name: string) => void held.delete(name),
  }
}

let storage: ReturnType<typeof fakeStorage>

beforeEach(() => {
  storage = fakeStorage()
  vi.stubGlobal('localStorage', storage)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// What the sent list held before the gift wrap was taken out: a BNB Chain gift with `wrapped` set to false.
const stored = (patch: Record<string, unknown> = {}) => ({
  chainId: 56,
  giftId: '14',
  sender: SENDER,
  claimKey: KEY,
  ticker: 'NVDAB',
  name: 'NVIDIA',
  usdcIn: '25000000',
  people: 1,
  madeAt: 1_799_000_000,
  final: null,
  wrapped: false,
  ...patch,
})

const open: BnbGift = { token: STOCK, sender: SENDER, claimKey: SENDER, expiry: EXPIRY, state: 'Open', amount: 1n, sealedNote: '0x' }
const reading = (gift: BnbGift): ChainReading => ({ chain: 'bnb', readings: { vault: BNB_VAULT, chainNow: NOW, byId: new Map([['14', gift]]) } })

function draw(record: Record<string, unknown>, fromOldSite: boolean, chainRead: ChainReading | null = reading(open)): string {
  storage.held.set('moi:sent', JSON.stringify([record]))
  const [sent] = listSent() as [SentGift]
  return renderToStaticMarkup(createElement(SentRow, { sent, chainRead: chainRead ?? undefined, fromOldSite, onChanged: () => undefined }))
}

const WRAP_TEXT = /wrap|5 cents|did not go through|cannot open it/i

describe('a BNB Chain row that carries the old wrap field', () => {
  it('says nothing about a gift wrap and offers no button for one, whether the gift is new or from the old site', () => {
    for (const html of [draw(stored(), false), draw(stored({ usdcIn: '0', name: '' }), true)]) {
      expect(html).not.toMatch(WRAP_TEXT)
      expect(html).not.toContain('Finish the gift wrap')
      expect(html).toContain('Waiting to be opened')
      expect(html).toMatch(/Waits until .+\. After that you can take it back here\./)
    }
  })

  it('keeps the facts line of a gift from the old site', () => {
    const html = draw(stored({ usdcIn: '0', name: '' }), true)
    expect(html).toMatch(/For one friend · sent .+ from the old Moi site on BNB Chain/)
  })

  it('keeps the facts line of a new gift, with its dollars', () => {
    expect(draw(stored(), false)).toMatch(/\$25 for one friend · sent .+ on BNB Chain/)
  })

  it('still offers the take-back once the gift ran out, and still says nothing about a wrap', () => {
    const html = draw(stored(), false, { chain: 'bnb', readings: { vault: BNB_VAULT, chainNow: EXPIRY + 5n, byId: new Map([['14', open]]) } })
    expect(html).toContain('Take it back')
    expect(html).toContain('It ran out of time. Take it back to the wallet that sent it.')
    expect(html).not.toMatch(WRAP_TEXT)
  })

  it('never links to the gift page without its key, which could only say the key is missing', () => {
    for (const html of [draw(stored(), false), draw(stored({ claimKey: null }), false)]) {
      expect(html).not.toMatch(/href="\/g\/bnb\/14"/)
    }
  })

  it('says nothing about a wrap when the chain did not answer', () => {
    const html = draw(stored(), false, null)
    expect(html).toContain('The chain did not answer for this one.')
    expect(html).not.toMatch(WRAP_TEXT)
  })
})

describe('the gift label on a row', () => {
  it('is visible text in the name line, ahead of the chip and the buttons, on a row from the old site too', () => {
    for (const html of [draw(stored(), false), draw(stored({ usdcIn: '0' }), true)]) {
      expect(html).toMatch(/<p class="sent-name">Gift 14 · NVIDIA \(NVDAB\)<span class="sent-chip" data-tone="waiting">Waiting to be opened<\/span><\/p>/)
      expect(html.indexOf('Gift 14 · NVIDIA (NVDAB)')).toBeLessThan(html.indexOf('sent-chip'))
      expect(html.indexOf('sent-chip')).toBeLessThan(html.indexOf('sent-actions'))
      expect(html).not.toMatch(/aria-hidden="true">[^<]*Gift 14/)
    }
  })

  it('keeps a long label and a very large gift number in the one name line, so the buttons stay where they are', () => {
    const long = 'International Business Machines Corporation Holding Company Inc'
    const html = draw(stored({ name: long, giftId: '9'.repeat(40) }), false, { chain: 'bnb', readings: { vault: BNB_VAULT, chainNow: EXPIRY + 5n, byId: new Map([['9'.repeat(40), open]]) } })
    expect(html).toContain(`Gift ${'9'.repeat(40)} · ${long} (NVDAB)`)
    expect(html.match(/<p class="sent-name">/g)).toHaveLength(1)
    expect(html.indexOf(long)).toBeLessThan(html.indexOf('sent-actions'))
    expect(html).toContain('Take it back')
  })

  it('has a style rule that breaks a long unbroken run, and a row whose text column may shrink', () => {
    const css = readFileSync(new URL('../src/components/sent/sent.css', import.meta.url), 'utf8')
    expect(css).toMatch(/\.sent-name \{[^}]*overflow-wrap: anywhere;/)
    expect(css).toMatch(/\.sent-row \{[^}]*grid-template-columns: 76px minmax\(0, 1fr\);/)
    expect(css).toMatch(/@media \(max-width: 599px\) \{[^@]*\.sent-row \{[^}]*grid-template-columns: minmax\(0, 1fr\);/)
  })
})
