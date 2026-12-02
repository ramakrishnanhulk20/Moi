// Not covered here: a real node, a real run, the page in a browser or its layout. These tests prove the words the
// break page prints for each answer the engine can give, the amount and time formats, the hand-backs section
// with and without a record, and the two states a card shows before it has read a gift.
import { readFileSync } from 'node:fs'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { decodeFunctionResult, encodeAbiParameters, encodeErrorResult, encodeFunctionResult, parseAbi, type Hex } from 'viem'
import { describe, expect, it, vi } from 'vitest'
import { BreakCard, BreakFacts, chainClock } from '../src/components/break/BreakCard.tsx'
import { BreakHow } from '../src/components/break/BreakHow.tsx'
import { BreakLive, BreakResult, formatAmount, unavailableWords, utcClock, utcDate, utcDateTime, type CheckedAddress } from '../src/components/break/BreakResult.tsx'
import { BreakTakeBacks } from '../src/components/break/BreakTakeBacks.tsx'
import { BREAK_GIFTS as CARD_GIFTS } from '@/lib/breakGifts.ts'
import { BREAK_GIFTS, type BreakRecord } from '../src/lib/breakGifts.ts'
import { ORDINARY_RECIPIENT, runBreakOn, type BreakGiftRead, type BreakOutcome, type BreakTarget } from '../src/lib/breakSim.ts'

// Vitest here has no "@/" alias, so each module the page imports that way is handed the real file by its own path.
vi.mock('@/components/proof/Rise.tsx', () => import('../src/components/proof/Rise.tsx'))
// The cards render this test config in place of the live one, BNB gift 14 and no Base gift, so no test here depends
// on which demo gift is live.
vi.mock('@/lib/breakGifts.ts', async () => {
  const live = await import('../src/lib/breakGifts.ts')
  return {
    ...live,
    BREAK_GIFTS: Object.freeze({ base: Object.freeze({ ...live.BREAK_GIFTS.base, giftId: null }), bnb: Object.freeze({ ...live.BREAK_GIFTS.bnb, giftId: 14n }) }),
  }
})
vi.mock('@/lib/breakSim.ts', () => import('../src/lib/breakSim.ts'))
vi.mock('@/lib/vaults.ts', () => import('../src/lib/vaults.ts'))

const EM_DASH = String.fromCodePoint(8212)
const NVDAB = '0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436'
const SENDER = '0x1234567890AbcdEF1234567890aBcdef12345678'
const BLOCKED = '0x098B716B8Aaf21512996dC57EB0615e2383E2f96'
const AMOUNT = 10_600_000_000_000_000n
// 12:58:12 UTC on 27 November 2026, when the BNB Chain demo gift runs out.
const EXPIRY = 1_795_784_292n
// 06:47:00 UTC the same morning.
const BLOCK_TIME = 1_795_762_020n

const gift: BreakGiftRead = { state: 'Open', token: NVDAB, amount: AMOUNT, expiry: EXPIRY, sender: SENDER, decimals: 18, symbol: 'NVDAB', time: BLOCK_TIME }

const outcome = (patch: Partial<BreakOutcome>): BreakOutcome => ({
  scenario: 'claim_ok',
  chain: 'bnb',
  result: 'paid',
  reason: null,
  moved: [],
  block: 12_345_678n,
  blockTime: BLOCK_TIME,
  clockMoved: false,
  recipient: ORDINARY_RECIPIENT,
  note: null,
  ...patch,
})

const paidMove = (to: string) => ({ token: NVDAB as `0x${string}`, from: BREAK_GIFTS.bnb.vault, to: to as `0x${string}`, amount: AMOUNT })

// The page's words with the tags taken off and the few characters React escapes put back.
const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .replace(/ ([.,:)])/g, '$1')
    .replace(/\( /g, '(')
    .trim()

const shown = (patch: Partial<BreakOutcome>, checked: CheckedAddress | null = null) =>
  renderToStaticMarkup(createElement(BreakResult, { outcome: outcome(patch), gift, checked }))

const FOOTER = 'Simulated at block 12,345,678 (06:47 UTC) on the public BNB Chain node. Nothing was sent.'
const MOVED_FOOTER = "Simulated at block 12,345,678 on the public BNB Chain node, with the vault's clock moved forward to 06:47 UTC so the gift has run out. Nothing was sent."

describe('the result of one run', () => {
  it('says a normal claim would be paid, to the address, with the amount and symbol', () => {
    const html = shown({ result: 'paid', moved: [paidMove(ORDINARY_RECIPIENT)] })
    expect(html).toContain('data-tone="ok"')
    // The live region is the row's own, so the answer carries none: two nested regions would be read twice.
    expect(html).not.toContain('role=')
    expect(textOf(html)).toBe(`Paid The vault would send 0.0106 NVDAB to ${ORDINARY_RECIPIENT}, a test address standing in for a friend, the way a friend’s gift opens. ${FOOTER}`)
  })

  it('says the stock token refused a sanctioned address, and what the list said', () => {
    const html = shown(
      { scenario: 'claim_sanctioned', result: 'refused', reason: 'UserSanctioned', recipient: BLOCKED },
      { address: BLOCKED, blocked: true },
    )
    expect(html).toContain('data-tone="gold-deep"')
    expect(textOf(html)).toBe(
      'Refused, as it should be Refused by the stock token: UserSanctioned. That address is on the token’s sanctions list today, so the whole claim is undone: nothing moves, and the gift stays in the vault for its sender. ' +
        `Address checked: ${BLOCKED}, on the list at that moment. ${FOOTER}`,
    )
  })

  it('says an address the list does not block is not on the list', () => {
    const html = shown({ scenario: 'claim_sanctioned', result: 'paid', moved: [paidMove(SENDER)], recipient: SENDER }, { address: SENDER, blocked: false })
    expect(textOf(html)).toContain(`Address checked: ${SENDER}, not on the list at that moment. ${FOOTER}`)
    expect(textOf(html)).toContain(`The vault would send 0.0106 NVDAB to ${SENDER}`)
  })

  it('leaves the address line out when no list answer came with the run', () => {
    expect(textOf(shown({ scenario: 'claim_sanctioned', result: 'refused', reason: 'PolicyForbids' }))).not.toContain('Address checked')
  })

  it('says the vault refused a claim after the gift ran out', () => {
    const html = shown({ scenario: 'claim_expired', result: 'refused', reason: 'GiftExpired', clockMoved: true })
    expect(textOf(html)).toBe(`Refused, as it should be Refused by the vault: GiftExpired. Once a gift’s time is up, nobody can open it. ${MOVED_FOOTER}`)
  })

  it('keeps the plain block line for a claim after the gift ran out when the clock was not moved', () => {
    const html = shown({ scenario: 'claim_expired', result: 'refused', reason: 'GiftExpired', clockMoved: false })
    expect(textOf(html)).toBe(`Refused, as it should be Refused by the vault: GiftExpired. Once a gift’s time is up, nobody can open it. ${FOOTER}`)
  })

  it('names no moved clock when the answer carries no clock', () => {
    const html = shown({ scenario: 'claim_expired', result: 'unavailable', reason: 'timeout', clockMoved: true, blockTime: null })
    expect(textOf(html)).toContain('Simulated at block 12,345,678 on the public BNB Chain node. Nothing was sent.')
  })

  it('says the vault refused a take-back from a wallet that did not send the gift', () => {
    const html = shown({ scenario: 'take_back_stranger', result: 'refused', reason: 'NotSender', recipient: '0x000000000000000000000000000000000000dEaD' })
    expect(html).toContain('data-tone="gold-deep"')
    expect(textOf(html)).toBe(`Refused, as it should be Refused by the vault: NotSender. Only the wallet that sent a gift can take it back. ${FOOTER}`)
  })

  it('says the vault refused a hand-back signed by a key that is not the gift’s', () => {
    const html = shown({ scenario: 'decline_wrong_key', result: 'refused', reason: 'BadKeySignature', recipient: SENDER })
    expect(textOf(html)).toBe(
      `Refused, as it should be Refused by the vault: BadKeySignature. Only the key in the gift’s link can hand it back to its sender. ${FOOTER}`,
    )
  })

  it('says any other refusal in one short sentence', () => {
    const html = shown({ scenario: 'claim_ok', result: 'refused', reason: 'unknown' })
    expect(textOf(html)).toBe(`Refused, as it should be Refused: unknown. Nothing moved. ${FOOTER}`)
  })

  it('says a take-back returns the shares to the sender', () => {
    const html = shown({ scenario: 'refund_after_expiry', result: 'returned', moved: [paidMove(SENDER)], recipient: SENDER, clockMoved: true })
    expect(html).toContain('data-tone="ok"')
    expect(textOf(html)).toBe(
      `Returned The vault sends 0.0106 NVDAB back to the sender ${SENDER}. Anyone can send this once the time is up, and the shares can only go to the sender. ${MOVED_FOOTER}`,
    )
  })

  it.each([
    ['rate_limited', 'it is busy'],
    ['timeout', 'it took too long'],
    ['method_refused', 'it does not run simulations right now'],
    ['GiftNotOpen', 'the gift is not open'],
    ['no_gift', 'there is no demo gift yet'],
    ['bad_answer', 'it gave an answer this page cannot read'],
    ['wrong_chain', 'it gave an answer this page cannot read'],
  ])('says the node did not answer when the reason is %s', (reason, words) => {
    const html = shown({ result: 'unavailable', reason, block: null, blockTime: null, recipient: null })
    expect(html).toContain('data-tone="pending"')
    expect(textOf(html)).toBe(`No answer The chain’s public node did not answer just now (${words}). Try again in a minute.`)
  })

  it('still names the block when the run got as far as reading one', () => {
    const html = shown({ result: 'unavailable', reason: 'timeout', blockTime: null })
    expect(textOf(html)).toContain('Simulated at block 12,345,678 on the public BNB Chain node. Nothing was sent.')
  })

  it('names the chain it ran on', () => {
    expect(textOf(shown({ chain: 'base', result: 'refused', reason: 'GiftExpired', scenario: 'claim_expired' }))).toContain('on the public Base node.')
    expect(textOf(shown({ chain: 'base', result: 'refused', reason: 'GiftExpired', scenario: 'claim_expired', clockMoved: true }))).toContain(
      "on the public Base node, with the vault's clock moved forward to 06:47 UTC",
    )
  })

  it('writes no em-dash in any answer', () => {
    for (const result of ['paid', 'refused', 'returned', 'unavailable'] as const) {
      expect(shown({ result, reason: 'unknown' })).not.toContain(EM_DASH)
    }
  })
})

describe('a sanctioned claim during an approver stop, run through the engine', () => {
  type Exchange = { method: string; status: number; body: string }
  type Recorded = { target: Omit<BreakTarget, 'giftId'> & { giftId: string }; exchanges: Exchange[] }
  const aggregate3 = parseAbi([
    'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] returnData)',
  ])
  // BNB gift 2's sanctioned run as the node answered it on 30 November 2026: the gift read, two list reads, then a
  // simulation the token refused with UserSanctioned.
  const recorded = JSON.parse(readFileSync(new URL('./fixtures/break/bnb-claim_sanctioned.json', import.meta.url), 'utf8')) as Recorded
  const USER_SANCTIONED = encodeErrorResult({ abi: parseAbi(['error UserSanctioned()']), errorName: 'UserSanctioned' })
  const APPROVER_STOPPED = encodeErrorResult({ abi: bStockGiftVaultAbi, errorName: 'ApproverStopped' })

  // The gift read's sixth answer is approverStopped(), so a vault under a stop reads true there.
  function stoppedRead(exchange: Exchange): Exchange {
    const reply = JSON.parse(exchange.body) as { result: Hex }
    const answers = decodeFunctionResult({ abi: aggregate3, functionName: 'aggregate3', data: reply.result })
    const changed = answers.map((answer, i) => (i === 5 ? { ...answer, returnData: encodeAbiParameters([{ type: 'bool' }], [true]) } : answer))
    return { ...exchange, body: JSON.stringify({ ...reply, result: encodeFunctionResult({ abi: aggregate3, functionName: 'aggregate3', result: changed }) }) }
  }

  async function rendered(stopped: boolean): Promise<Readonly<{ outcome: BreakOutcome; text: string }>> {
    const [read, ...rest] = recorded.exchanges
    if (read === undefined || rest.length !== 3) throw new Error('the recorded run is not a gift read, two list reads and a simulation')
    const replies = stopped
      ? [stoppedRead(read), ...rest.slice(0, 2), ...rest.slice(2).map((sim) => ({ ...sim, body: sim.body.replaceAll(USER_SANCTIONED, APPROVER_STOPPED) }))]
      : recorded.exchanges
    let calls = 0
    const fetchFn: typeof fetch = async (_input, init) => {
      const next = replies[calls]
      calls += 1
      const method = (JSON.parse(String(init?.body)) as { method: string }).method
      if (next === undefined || next.method !== method) throw new Error(`unexpected call ${calls}: ${method}`)
      return new Response(next.body, { status: next.status, headers: { 'content-type': 'application/json' } })
    }
    const outcome = await runBreakOn({ ...recorded.target, giftId: BigInt(recorded.target.giftId) }, 'claim_sanctioned', { fetchFn })
    const html = renderToStaticMarkup(createElement(BreakResult, { outcome, gift, checked: { address: BLOCKED, blocked: true } }))
    return { outcome, text: textOf(html) }
  }

  it('shows the token refusing the address when the token is what refused', async () => {
    const { outcome, text } = await rendered(false)
    expect(outcome).toMatchObject({ result: 'refused', reason: 'UserSanctioned' })
    expect(text).toContain('Refused, as it should be Refused by the stock token: UserSanctioned.')
  })

  it('never renders "Refused by the stock token" for an ApproverStopped answer', async () => {
    const { outcome, text } = await rendered(true)
    expect(outcome).toMatchObject({ result: 'unavailable', reason: 'disagreement' })
    expect(text).not.toContain('Refused by the stock token')
    expect(text).not.toContain('Refused, as it should be')
    expect(text).not.toContain('ApproverStopped')
    expect(text).toContain('Not shown The chain answered with a refusal this test does not check, so this run shows nothing.')
    expect(text).not.toContain('did not answer just now')
  })
})

describe('the live region under a row', () => {
  it('is empty and polite when there is no answer yet', () => {
    expect(renderToStaticMarkup(createElement(BreakLive))).toBe('<div class="break-live" role="status" aria-live="polite"></div>')
  })

  it('holds the answer inside itself once there is one', () => {
    const answer = createElement(BreakResult, { outcome: outcome({ result: 'paid', moved: [paidMove(ORDINARY_RECIPIENT)] }), gift, checked: null })
    const html = renderToStaticMarkup(createElement(BreakLive, null, answer))
    expect(html.startsWith('<div class="break-live" role="status" aria-live="polite"><div class="break-result">')).toBe(true)
    expect(html.endsWith('</div></div>')).toBe(true)
    expect(textOf(html)).toContain('Paid The vault would send 0.0106 NVDAB')
  })
})

describe('the chain clock the facts line uses', () => {
  const none = { claim_ok: null, claim_sanctioned: null, claim_expired: null, take_back_stranger: null, decline_wrong_key: null, refund_after_expiry: null }
  const ran = (patch: Partial<BreakOutcome>) => ({ outcome: outcome(patch), checked: null })

  it('starts at the time the gift was read at', () => {
    expect(chainClock(BLOCK_TIME, none)).toBe(BLOCK_TIME)
  })

  it('is unknown only when there is no read and no run', () => {
    expect(chainClock(null, none)).toBeNull()
  })

  it('takes the newest time of the two claim runs when it is later than the read', () => {
    expect(chainClock(50n, { ...none, claim_ok: ran({ blockTime: 100n }), claim_sanctioned: ran({ scenario: 'claim_sanctioned', blockTime: 200n }) })).toBe(200n)
    expect(chainClock(50n, { ...none, claim_ok: ran({ blockTime: 300n }), claim_sanctioned: ran({ scenario: 'claim_sanctioned', blockTime: 200n }) })).toBe(300n)
  })

  it('takes the time of the take-back and hand-back runs too, which leave the clock alone', () => {
    expect(chainClock(50n, { ...none, take_back_stranger: ran({ scenario: 'take_back_stranger', blockTime: 400n }) })).toBe(400n)
    expect(chainClock(50n, { ...none, claim_ok: ran({ blockTime: 300n }), decline_wrong_key: ran({ scenario: 'decline_wrong_key', blockTime: 600n }) })).toBe(600n)
  })

  it('never goes back to an earlier time than the read', () => {
    expect(chainClock(500n, { ...none, claim_ok: ran({ blockTime: 100n }) })).toBe(500n)
  })

  it('ignores the two expiry runs, whose clock was moved past the gift end', () => {
    expect(chainClock(BLOCK_TIME, { ...none, claim_expired: ran({ scenario: 'claim_expired', blockTime: EXPIRY + 1n }), refund_after_expiry: ran({ scenario: 'refund_after_expiry', blockTime: EXPIRY + 1n }) })).toBe(BLOCK_TIME)
  })

  it('ignores a claim run that gave no time', () => {
    expect(chainClock(BLOCK_TIME, { ...none, claim_ok: ran({ result: 'unavailable', blockTime: null }) })).toBe(BLOCK_TIME)
  })

  it('makes the facts line say ran out on a gift read after its end, before any run', () => {
    const late: BreakGiftRead = { ...gift, time: EXPIRY + 60n }
    const text = textOf(renderToStaticMarkup(createElement(BreakFacts, { chain: 'bnb', read: { kind: 'read', gift: late }, chainTime: chainClock(late.time, none), onAgain: () => undefined })))
    expect(text).toContain('· ran out 27 Nov 2026, 12:58:12 UTC')
  })

  it('makes the facts line say runs out on a gift read before its end', () => {
    const text = textOf(renderToStaticMarkup(createElement(BreakFacts, { chain: 'bnb', read: { kind: 'read', gift }, chainTime: chainClock(gift.time, none), onAgain: () => undefined })))
    expect(text).toContain('· runs out 27 Nov 2026, 12:58:12 UTC')
  })
})

describe('amounts and times', () => {
  it.each([
    [0n, 18, '0'],
    [1n, 18, '0.000000000000000001'],
    [10_600_000_000_000_000n, 18, '0.0106'],
    [12_345_678_901_234_567_890n, 18, '12.3457'],
    [1_500_000n, 6, '1.5'],
    [123_456_000_000_000_000_000_000n, 18, '123,456'],
    [999_999_900_000_000_000_000_000n, 18, '999,999'],
    [1_234_567_500_000_000_000_000_000n, 18, '1,234,567'],
    [99_999_999_999_000_000_000_000n, 18, '100,000'],
  ])('prints %s at %s decimals as %s', (amount, decimals, text) => {
    expect(formatAmount(amount, decimals)).toBe(text)
  })

  it('prints UTC moments by hand', () => {
    expect(utcDateTime(EXPIRY)).toBe('27 Nov 2026, 12:58:12 UTC')
    expect(utcDate(EXPIRY)).toBe('27 Nov 2026 UTC')
    expect(utcClock(BLOCK_TIME)).toBe('06:47 UTC')
  })

  it('has a plain word for every reason and a safe one for the rest', () => {
    expect(unavailableWords(null)).toBe('it gave an answer this page cannot read')
    expect(unavailableWords('constructor')).toBe('it gave an answer this page cannot read')
  })
})

describe('the facts line under a chain', () => {
  const facts = (read: Parameters<typeof BreakFacts>[0]['read'], chainTime: bigint | null = null) =>
    renderToStaticMarkup(createElement(BreakFacts, { chain: 'bnb', read, chainTime, onAgain: () => undefined }))

  it('reads the gift out: id, amount, sender, and when it runs out', () => {
    expect(textOf(facts({ kind: 'read', gift }))).toBe('Gift 14 · 0.0106 NVDAB · sent by 0x1234…5678 · runs out 27 Nov 2026, 12:58:12 UTC')
  })

  it('says the gift runs out while the chain’s clock is before its end', () => {
    expect(textOf(facts({ kind: 'read', gift }, EXPIRY - 1n))).toContain('· runs out 27 Nov 2026, 12:58:12 UTC')
    expect(textOf(facts({ kind: 'read', gift }, null))).toContain('· runs out 27 Nov 2026, 12:58:12 UTC')
  })

  it('says the gift ran out from the moment of its end, as the vault counts it', () => {
    for (const time of [EXPIRY, EXPIRY + 1n, EXPIRY + 86_400n]) {
      const text = textOf(facts({ kind: 'read', gift }, time))
      expect(text).toBe('Gift 14 · 0.0106 NVDAB · sent by 0x1234…5678 · ran out 27 Nov 2026, 12:58:12 UTC')
    }
  })

  it('says a gift that is no longer open refuses every claim, and keeps the facts', () => {
    const text = textOf(facts({ kind: 'read', gift: { ...gift, state: 'TakenBack' } }))
    expect(text).toContain('Gift 14 ·')
    expect(text).toContain('This demo gift is no longer open, so the vault refuses every claim on it. The real hand-back below shows how it ended.')
  })

  it('does not say the gift is closed while it is open', () => {
    expect(textOf(facts({ kind: 'read', gift }))).not.toContain('no longer open')
  })

  it('says it is reading while the chain has not answered', () => {
    expect(textOf(facts({ kind: 'reading' }))).toBe('Reading the gift from the chain.')
  })

  it('says the demo gift is being set up when the chain has none', () => {
    expect(textOf(facts({ kind: 'none' }))).toBe('Moi’s demo gift on BNB Chain is being set up.')
  })

  it('says why the node did not answer and offers another try', () => {
    const html = facts({ kind: 'unavailable', reason: 'rate_limited' })
    expect(textOf(html)).toBe('The chain’s public node did not answer just now (it is busy). Try again in a minute. Try again')
    expect(html).toContain('<button')
  })
})

describe('a chain card before it has read a gift', () => {
  const buttons = (html: string) => [...html.matchAll(/<button\b[^>]*>/g)].map((match) => match[0])

  it('says the demo gift is being set up when the chain has no gift id, with all six buttons off', () => {
    expect(CARD_GIFTS.base.giftId).toBeNull()
    const html = renderToStaticMarkup(createElement(BreakCard, { chain: 'base' }))
    const text = textOf(html)
    expect(text).toContain('Base Moi’s demo gift on Base is being set up.')
    expect(text).toContain('See the vault')
    const found = buttons(html)
    expect(found).toHaveLength(6)
    for (const button of found) expect(button).toContain('disabled')
    expect(html).toContain(`href="https://basescan.org/address/${BREAK_GIFTS.base.vault}"`)
  })

  it('shows the six rows and the address field word for word', () => {
    const text = textOf(renderToStaticMarkup(createElement(BreakCard, { chain: 'base' })))
    for (const words of [
      'Open it to a normal address',
      'A claim with a valid key to an ordinary wallet.',
      'Open it to a sanctioned address',
      'The stock token’s own list decides.',
      'Or try any address',
      'Open it after it runs out',
      'The clock is moved past the gift’s end.',
      'Take it back as a stranger',
      'A wallet that did not send the gift asks for it back.',
      'Hand it back without its key',
      'A hand-back signed by a key that is not the gift’s.',
      'Let it run out, then take it back',
      'Anyone may send this once the time is up.',
    ]) {
      expect(text).toContain(words)
    }
    expect(renderToStaticMarkup(createElement(BreakCard, { chain: 'base' }))).toContain('placeholder="0x…"')
  })

  it('says it is reading while the BNB Chain gift is being read, with the buttons off until it is', () => {
    const html = renderToStaticMarkup(createElement(BreakCard, { chain: 'bnb' }))
    expect(textOf(html)).toContain('Reading the gift from the chain.')
    expect(html).toContain(`href="https://bscscan.com/address/${BREAK_GIFTS.bnb.vault}"`)
    for (const button of buttons(html)) expect(button).toContain('disabled')
  })

  it('has one empty live region under each row before any run, on both chains', () => {
    for (const chain of ['base', 'bnb'] as const) {
      const html = renderToStaticMarkup(createElement(BreakCard, { chain }))
      const rows = html.split('<li class="break-row">').slice(1)
      expect(rows).toHaveLength(6)
      for (const row of rows) expect(row.split('<div class="break-live" role="status" aria-live="polite"></div>')).toHaveLength(2)
    }
  })

  it('writes no em-dash and no error line before anything is typed', () => {
    const html = renderToStaticMarkup(createElement(BreakCard, { chain: 'bnb' }))
    expect(html).not.toContain(EM_DASH)
    expect(html).not.toContain('That is not an address.')
  })
})

describe('the real hand-backs', () => {
  const record: BreakRecord = { txHash: `0x${'ab'.repeat(32)}`, giftId: 14n, block: 99_000_000n, at: 1_795_856_730n }

  it('says not recorded yet for a chain with no record, and links nothing', () => {
    const html = renderToStaticMarkup(createElement(BreakTakeBacks, { records: { base: null, bnb: null } }))
    expect(textOf(html)).toBe('Real hand-backs Base Not recorded yet. BNB Chain Not recorded yet.')
    expect(html).not.toContain('<a')
  })

  it('says the gift went back, with its date and a link to the transaction, when a record exists', () => {
    const html = renderToStaticMarkup(createElement(BreakTakeBacks, { records: { base: null, bnb: record } }))
    expect(textOf(html)).toBe('Real hand-backs Base Not recorded yet. BNB Chain Gift 14 went back to its sender on 28 Nov 2026 UTC. See the transaction')
    expect(html).toContain(`href="https://bscscan.com/tx/${record.txHash}"`)
  })

  it('rises in, as the proof page’s sections do', () => {
    const html = renderToStaticMarkup(createElement(BreakTakeBacks, { records: { base: null, bnb: null } }))
    expect(html.startsWith('<section class="proof-rise proof-part" data-seen="false" aria-labelledby="break-takebacks">')).toBe(true)
  })

  it('never says not recorded yet for a chain that has a record', () => {
    const html = renderToStaticMarkup(createElement(BreakTakeBacks, { records: { base: { ...record, giftId: 3n }, bnb: record } }))
    expect(html).not.toContain('Not recorded yet')
    expect(textOf(html)).toContain('Gift 3 went back to its sender')
    expect(html).toContain(`href="https://basescan.org/tx/${record.txHash}"`)
  })

  it('reads the committed records when none are passed', () => {
    const text = textOf(renderToStaticMarkup(createElement(BreakTakeBacks)))
    expect(text.startsWith('Real hand-backs Base')).toBe(true)
    expect(text).toContain('Gift 3 went back to its sender on 30 Nov 2026 UTC.')
  })
})

describe('how this works', () => {
  it('says the three paragraphs word for word and links the security page', () => {
    const html = renderToStaticMarkup(createElement(BreakHow))
    const text = textOf(html)
    expect(text).toContain('A simulation asks the chain’s public node to run a transaction as if it were sent, on the chain as it is now, and report what would happen.')
    expect(text).toContain('Nothing is signed by a wallet, nothing is sent, and no fee is paid.')
    expect(text).toContain('So for each opening this page makes a throwaway key and, inside the simulation only, puts it where the gift’s key is kept.')
    expect(text).toContain('The take-back and hand-back tries use no such stand-in: they are sent from a stranger’s wallet, or signed by a wrong key, exactly as an attacker would.')
    expect(text).toContain('The vault’s code, the gift, the stock token and its sanctions list are all real.')
    expect(text).toContain('The block number on each result is where it ran, so anyone can check it.')
    expect(html.startsWith('<section class="proof-rise proof-part" data-seen="false" aria-labelledby="break-how">')).toBe(true)
    expect(html).toContain('<a href="/docs/security">More on how Moi keeps gifts safe</a>')
    expect(html).not.toContain(EM_DASH)
  })
})
