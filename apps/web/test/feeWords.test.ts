// Not covered here: what the BNB Chain approval really costs, or how the people count is worked out. These tests pin
// only the words: the wallet pays an approval fee for each gift that needs one, and the count says people "got" a stock.
import { readdirSync, readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { Questions } from '../src/components/landing/Questions.tsx'

vi.mock('@/lib/bnbSendWords.ts', () => import('../src/lib/bnbSendWords.ts'))
vi.mock('@/lib/vaults.ts', () => import('../src/lib/vaults.ts'))
vi.mock('../src/components/landing/GiftChoice.tsx', () => ({
  useGiftChoice: () => ({ feed: { state: 'loading' } }),
  AMOUNTS_USD: [10, 25, 50, 100],
}))

const readText = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

const DOCS_DIR = new URL('../content/docs/', import.meta.url)
const docPages = readdirSync(DOCS_DIR)
  .filter((name) => name.endsWith('.mdx'))
  .map((name) => ({ name, text: readFileSync(new URL(name, DOCS_DIR), 'utf8') }))

describe('the BNB Chain approval fee', () => {
  it('reads at least one docs page, so the checks below cannot pass on an empty folder', () => {
    expect(docPages.length).toBeGreaterThan(0)
  })

  it('is never called a first-approval cost in any docs page', () => {
    for (const page of docPages) expect(page.text.toLowerCase().includes('first approval'), `${page.name} says "first approval"`).toBe(false)
  })

  it('is never called a first-approval cost in the README', () => {
    expect(readText('../../../README.md').toLowerCase().includes('first approval')).toBe(false)
  })

  it('is said on the landing page as a fee for each gift, not for the first approval', () => {
    const page = renderToStaticMarkup(createElement(Questions))
    expect(page).toContain('for each gift')
    expect(page.toLowerCase()).not.toContain('first approval')
  })
})

describe('the people count', () => {
  const sources = ['../src/components/landing/HeroProof.tsx', '../src/components/proof/ProofStage.tsx', '../content/docs/proof.mdx']

  // A bare boolean with a label keeps a failure to one line instead of printing the whole source file.
  it.each(sources)('%s says people got a stock, never that they hold one', (path) => {
    const text = readText(path)
    for (const old of ['people hold', 'person holds', 'hold a stock']) expect(text.includes(old), `${path} says "${old}"`).toBe(false)
  })

  it.each(sources.slice(0, 2))('%s writes the sentence with "got" for one person and for many', (path) => {
    const text = readText(path)
    for (const word of ['person got', 'people got']) expect(text.includes(word), `${path} lacks "${word}"`).toBe(true)
  })
})
