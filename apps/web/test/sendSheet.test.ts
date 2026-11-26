// Not covered here: a click on the copy button, the clipboard, the timer that turns "Copied" back into "Copy", and
// how any of it looks. Those need a browser. These tests prove what the list draws under a line, for each state of
// the line and each kind of ask, with a static render.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SendSheet } from '../src/components/send/SendSheet.tsx'
import type { AskAmount } from '../src/lib/approvalAsk.ts'
import type { RowState } from '../src/lib/sendRun.ts'

type Row = Readonly<{ id: string; state: RowState; hash: null }>

const row = (id: string, state: RowState): Row => ({ id, state, hash: null })
const ALLOW: AskAmount = { amount: '0.0055', symbol: 'NVDAB' }

const draw = (rows: readonly Row[], ask?: (row: Row) => AskAmount | 'batch' | null) =>
  renderToStaticMarkup(createElement(SendSheet<Row>, { rows, label: (entry) => `Line ${entry.id}`, chain: 'BNB Chain', explorerTx: undefined, ...(ask === undefined ? {} : { ask }) }))

describe('what the list says under a line', () => {
  it('shows the exact amount and a copy button under a line whose wallet is open', () => {
    const html = draw([row('one', 'in_wallet')], () => ALLOW)
    expect(html).toContain('class="send-row-ask"')
    expect(html).toContain('<strong class="send-row-ask-figure">0.0055 NVDAB</strong>')
    expect(html).toContain('If your wallet asks how much to allow, use ')
    expect(html).toMatch(/<button type="button" class="send-row-copy" aria-live="polite">Copy<\/button>/)
    expect(html).toContain('If it already shows an amount, leave it as it is. Less than this stops the gift, and nothing is lost.')
  })

  it('puts the note under the line as its fourth part, after the mark, the label and the state', () => {
    const html = draw([row('one', 'in_wallet')], () => ALLOW)
    const parts = [html.indexOf('send-row-mark'), html.indexOf('send-row-label'), html.indexOf('send-row-state'), html.indexOf('send-row-ask"')]
    expect(parts.every((at) => at >= 0)).toBe(true)
    expect([...parts].sort((a, b) => a - b)).toEqual(parts)
  })

  it('shows neither the amount nor the button under a line that is not in the wallet', () => {
    for (const state of ['waiting', 'working', 'confirming', 'done', 'failed'] as const) {
      const html = draw([row('one', state)], () => ALLOW)
      expect(html).not.toContain('send-row-ask')
      expect(html).not.toContain('send-row-copy')
      expect(html).not.toContain('0.0055')
    }
  })

  it('shows the note for a batch, with no amount and no button', () => {
    const html = draw([row('together', 'in_wallet')], () => 'batch')
    expect(html).toContain('Your wallet shows the steps of this gift together. If it lets you change an amount, leave it as it is.')
    expect(html).not.toContain('send-row-copy')
    expect(html).not.toContain('send-row-ask-figure')
  })

  it('shows nothing when the ask has nothing to say for the line', () => {
    expect(draw([row('one', 'in_wallet')], () => null)).not.toContain('send-row-ask')
  })

  it('draws the list as before when there is no ask at all', () => {
    const rows = [row('one', 'done'), row('two', 'in_wallet'), row('three', 'waiting')]
    const html = draw(rows)
    expect(html).not.toContain('send-row-ask')
    expect(html).not.toContain('send-row-copy')
    expect(html.match(/<li /g)).toHaveLength(3)
    expect(html).toContain('Line two')
  })

  it('asks only about the lines whose wallet is open, and passes the line itself', () => {
    const seen: string[] = []
    const html = draw([row('one', 'done'), row('two', 'in_wallet'), row('three', 'waiting')], (entry) => {
      seen.push(entry.id)
      return ALLOW
    })
    expect(seen).toEqual(['two'])
    expect(html.match(/class="send-row-ask"/g)).toHaveLength(1)
  })
})
