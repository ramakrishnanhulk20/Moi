// Not covered here: a browser, a wallet, a real node, Moi's real servers, or how a row looks. Rows are drawn with a
// static render from a saved record and a reading of the vault, and the steps behind each button are run on their
// own with a stand-in server and a stand-in receipt. A few rows are tapped through their own buttons with the row's
// hooks held by this file instead of React, so what React does between renders is not covered either. These tests
// prove which way back each kind of gift offers, what the row says before the tap about who pays, that the sending
// wallet's own way stays reachable after Moi turns a hand-back down, goes quiet, or sends one the page cannot see land,
// that a take-back counts only on the vault's own event, and that every row, old or new, names its gift in visible text.
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BaseError, encodeAbiParameters, encodeErrorResult, encodeEventTopics, getAddress, type Abi, type AbiEvent, type Address, type Hex } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SentRow } from '../src/components/sent/SentRow.tsx'
import { confirmWalletBack, placeOf, removeFromList, runMoiHandBack, vaultRevertNamer, VaultSentRow, walletBack, type Back, type VaultPlace } from '../src/components/sent/VaultSentRow.tsx'
import { BNB_VAULT } from '../src/lib/bnbChain.ts'
import { declineRefusal } from '../src/lib/claimWords.ts'
import { listSent, sentGiftKey, type SentGift } from '../src/lib/sentGifts.ts'
import type { ChainReading, VaultSentReadings } from '../src/lib/sentRead.ts'
import { BACK_LOST_TOUCH, giftLabel, TAKE_BACK_WORDS, VAULT_SENT_WORDS, VAULT_TAKE_BACK_WORDS, vaultBackRevertWords } from '../src/lib/sentWords.ts'
import { closeCall, refundCall, takeBackCall, type WalletCall } from '../src/lib/takeBack.ts'
import { requestVaultDecline } from '../src/lib/vaultClaimRequest.ts'
import { confirmVaultDecline, type VaultChainId, type VaultGiftSnapshot, type VaultReader } from '../src/lib/vaultGiftRead.ts'
import { currentVaultOn, firstVaultOn } from '../src/lib/vaults.ts'

// This suite has no browser to tap in, so a tapped row runs with its hooks held here: each hook call takes the next
// cell, and the next drawing reads what the last tap left in them. Outside a tapped drawing every hook is React's own.
const held = vi.hoisted(() => ({ cells: null as { value: unknown }[] | null, at: 0 }))

vi.mock('react', async (importOriginal) => {
  const real = await importOriginal<typeof import('react')>()
  const cell = (first: () => unknown): { value: unknown } => {
    const cells = held.cells as { value: unknown }[]
    const index = held.at++
    if (index === cells.length) cells.push({ value: first() })
    return cells[index] as { value: unknown }
  }
  const useState = (start: unknown) => {
    if (held.cells === null) return real.useState(start)
    const one = cell(() => (typeof start === 'function' ? (start as () => unknown)() : start))
    const set = (next: unknown) => {
      one.value = typeof next === 'function' ? (next as (was: unknown) => unknown)(one.value) : next
    }
    return [one.value, set]
  }
  const useRef = (start: unknown) => (held.cells === null ? real.useRef(start) : cell(() => ({ current: start })).value)
  const useEffect = (...args: Parameters<typeof real.useEffect>) => (held.cells === null ? real.useEffect(...args) : undefined)
  // The server's answer: a tapped row has no window to read an origin from, as a row drawn on the server has none.
  const useSyncExternalStore = (...args: Parameters<typeof real.useSyncExternalStore<unknown>>) =>
    held.cells === null ? real.useSyncExternalStore(...args) : (args[2] ?? args[1])()
  return { ...real, useState, useRef, useEffect, useSyncExternalStore }
})

// The real request and receipt check, which a tapped row's test replaces for one call at a time.
vi.mock('../src/lib/vaultClaimRequest.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/vaultClaimRequest.ts')>()
  return { ...real, requestVaultDecline: vi.fn(real.requestVaultDecline) }
})
vi.mock('../src/lib/vaultGiftRead.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/vaultGiftRead.ts')>()
  return { ...real, confirmVaultDecline: vi.fn(real.confirmVaultDecline) }
})
// The keepers' health is read from the network, so the answer the rows read is held here: none, as on the server,
// unless a test sets one. Which chains count is still worked out by the helper's own rule.
const keepers = vi.hoisted(() => ({ answer: null as unknown }))
vi.mock('../src/lib/keeperHealth.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/keeperHealth.ts')>()
  return { ...real, useKeeperWorking: (chainIds: readonly number[]) => real.keeperWorkingOn(real.parseKeeperHealth(keepers.answer), chainIds) }
})

const keepersWorkingOn = (...working: number[]) => ({
  kind: 'keeper_health',
  chains: [8453, 56].map((chainId) => ({ chainId, lastOkAt: working.includes(chainId) ? 1_800_000_000 : null, healthy: working.includes(chainId) })),
})

// Vitest here has no "@/" alias, so each module the rows import that way is handed the real file by its own path.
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

function need<T>(value: T | null): T {
  if (value === null) throw new Error('The vault list is missing a vault these tests read.')
  return value
}

const BASE_V3 = need(currentVaultOn(8453)).address
const BNB_V3 = need(currentVaultOn(56)).address
const BASE_FIRST = need(firstVaultOn(8453)).address
const SENDER = getAddress('0x96e854abddc5c618ca843956d1303017b586ab75')
const OTHER = getAddress('0x1111111111111111111111111111111111111111')
const STOCK = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const ZERO = '0x0000000000000000000000000000000000000000' as const
const KEY: Hex = '0x00000000000000000000000000000000000000000000000000000000000000a1'
const TX: Hex = `0x${'ab'.repeat(32)}`
const ONE = 10n ** 18n
const NOW = 1_800_000_000n
const EXPIRY = NOW + 30n * 86_400n
const noop = () => undefined

afterEach(() => {
  keepers.answer = null
  vi.unstubAllGlobals()
})

// What renderToStaticMarkup does to text, so a sentence can be looked for as it sits in the page.
const asHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#x27;')

const vaultOf = (chainId: VaultChainId): Address => (chainId === 8453 ? BASE_V3 : BNB_V3)
const abiOf = (chainId: VaultChainId): Abi => (chainId === 8453 ? b20GiftVaultAbi : bStockGiftVaultAbi)
const coinOf = (chainId: VaultChainId) => (chainId === 8453 ? 'ETH' : 'BNB')

const sent = (chainId: VaultChainId, patch: Partial<SentGift> = {}): SentGift => ({
  chainId,
  vault: vaultOf(chainId),
  giftId: '41',
  sender: SENDER,
  claimKey: KEY,
  ticker: 'NVDA',
  name: 'NVIDIA',
  usdcIn: '5000000',
  people: 1,
  madeAt: 1_799_000_000,
  final: null,
  ...patch,
})

const snapshot = (state: VaultGiftSnapshot['gift']['state'], patch: Partial<VaultGiftSnapshot['gift']> = {}, chainNow = NOW): VaultGiftSnapshot => {
  const gift = { sender: SENDER, token: STOCK, claimKey: OTHER, gateToken: ZERO, amountPerSlot: 2n * ONE, gateMin: 0n, opensAt: 0n, expiry: EXPIRY, slots: 1, claimed: 0, state, note: '0x', ...patch } as const
  return {
    blockNumber: 777n,
    chainNow,
    gift,
    slotsLeft: state === 'Open' ? gift.slots - gift.claimed : 0,
    approverStopped: false,
    approvalEpoch: 0n,
    token: { name: 'NVIDIA', symbol: 'NVDA', decimals: 18 },
    sharesPerSlot: 2n * ONE,
  }
}

const readingOf = (chainId: VaultChainId, found: VaultGiftSnapshot | undefined): VaultSentReadings => ({
  chainId,
  vault: vaultOf(chainId),
  blockNumber: 777n,
  chainNow: found?.chainNow ?? NOW,
  byId: new Map(found === undefined ? [] : [['41', found]]),
})

function drawRow(chainId: VaultChainId, record: SentGift, found: VaultGiftSnapshot | undefined, begin?: { back?: Back; fellBack?: boolean }): string {
  return renderToStaticMarkup(createElement(VaultSentRow, { sent: record, readings: readingOf(chainId, found), onChanged: noop, ...(begin === undefined ? {} : { begin }) }))
}

function drawAny(record: SentGift, chainRead: ChainReading | undefined): string {
  return renderToStaticMarkup(createElement(SentRow, { sent: record, chainRead, fromOldSite: false, onChanged: noop }))
}

const v3Read = (chainId: VaultChainId, found: VaultGiftSnapshot | undefined): ChainReading => ({ chain: 'v3', readings: readingOf(chainId, found) })

type Shown = ReactElement<{ children?: ReactNode; onClick?: () => void; call?: WalletCall; must?: Address | null }>

function shownIn(node: ReactNode): Shown[] {
  if (Array.isArray(node)) return node.flatMap(shownIn)
  if (!isValidElement<{ children?: ReactNode }>(node)) return []
  return [node as Shown, ...shownIn(node.props.children)]
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return isValidElement<{ children?: ReactNode }>(node) ? textOf(node.props.children) : ''
}

/** The words of every alert line in a drawn row. */
const alertsIn = (html: string) => [...html.matchAll(/<p class="sent-alert"[^>]*>([^<]*)<\/p>/g)].map((found) => found[1])

/**
 * A row drawn from `record` and `found`, whose buttons can be tapped by their words. Each tap waits for every step
 * the button started, then draws the row again. `reread` draws it from a new reading, as the page does after onChanged.
 */
function tapRow(chainId: VaultChainId, record: SentGift, found: VaultGiftSnapshot, onChanged: () => void = noop) {
  const cells: { value: unknown }[] = []
  let readings = readingOf(chainId, found)
  let tree!: ReactElement
  const draw = () => {
    held.cells = cells
    held.at = 0
    try {
      tree = VaultSentRow({ sent: record, readings, onChanged })
    } finally {
      held.cells = null
    }
  }
  draw()
  return {
    tap: async (words: string) => {
      const button = shownIn(tree).find((one) => one.type === 'button' && textOf(one) === words)
      if (button?.props.onClick === undefined) throw new Error(`The row shows no "${words}" button.`)
      button.props.onClick()
      await new Promise((settle) => setTimeout(settle, 0))
      draw()
    },
    reread: (next: VaultGiftSnapshot) => {
      readings = readingOf(chainId, next)
      draw()
    },
    html: () => renderToStaticMarkup(tree),
    /** The call and the one wallet the wallet part was handed, or undefined while the row shows no wallet part. */
    wallet: () => {
      const part = shownIn(tree).find((one) => typeof one.type !== 'string' && one.props.call !== undefined)
      return part === undefined ? undefined : { call: part.props.call, must: part.props.must }
    },
  }
}

const CHAINS = [8453, 56] as const

describe('a version 3 row on either chain', () => {
  it.each(CHAINS)('a held, sponsored key offers the Moi-paid hand-back and says no wallet opens, on chain %i', (chainId) => {
    const html = drawAny(sent(chainId), v3Read(chainId, snapshot('Open')))
    expect(html).toContain('Gift 41 · NVIDIA (NVDA)')
    expect(html).toContain('Waiting to be opened')
    expect(html).toContain(`>${TAKE_BACK_WORDS.decline.offer}</button>`)
    expect(html).toContain(VAULT_SENT_WORDS.moiPays)
    expect(html).toContain('Moi pays the fee. No wallet opens.')
    expect(html).not.toContain('Your wallet opens')
    expect(html).not.toContain(asHtml(VAULT_SENT_WORDS.notSponsored))
    expect(html).not.toContain(asHtml(VAULT_SENT_WORDS.noKey))
  })

  it('says the fee line under the button, not above it, before any tap', () => {
    const html = drawAny(sent(8453), v3Read(8453, snapshot('Open')))
    expect(html.indexOf('Take it back</button>')).toBeGreaterThan(-1)
    expect(html.indexOf(VAULT_SENT_WORDS.moiPays)).toBeGreaterThan(html.indexOf('Take it back</button>'))
  })

  it('asks in the decline words and nothing else once the sender taps, and still says who pays', () => {
    const html = drawRow(8453, sent(8453), snapshot('Open'), { back: { step: 'asking' } })
    expect(html).toContain(asHtml(TAKE_BACK_WORDS.decline.ask))
    expect(html).toContain(`>${TAKE_BACK_WORDS.decline.yes}</button>`)
    expect(html).toContain('Leave it')
    expect(html).toContain(VAULT_SENT_WORDS.moiPays)
  })

  it('says the keeper line only for a gift Moi covers, and never "within a day"', () => {
    keepers.answer = keepersWorkingOn(8453)
    const covered = drawAny(sent(8453), v3Read(8453, snapshot('Open')))
    expect(covered).toContain('If nobody opens it by')
    expect(covered).toContain('Moi sends it back to you by itself.')
    expect(covered).not.toContain('within a day')
    expect(covered).not.toContain('comes back to your wallet by itself')
    const small = drawAny(sent(8453, { usdcIn: '400000' }), v3Read(8453, snapshot('Open')))
    expect(small).not.toContain('If nobody opens it by')
    expect(small).toMatch(/Waits until [^<]+\./)
  })

  it.each(CHAINS)('a drop row promises back only what nobody has opened, on chain %i', (chainId) => {
    keepers.answer = keepersWorkingOn(chainId)
    const html = drawAny(sent(chainId, { people: 5, usdcIn: '25000000', claimKey: null }), v3Read(chainId, snapshot('Open', { slots: 5, claimed: 2 })))
    expect(html).toMatch(/Whatever nobody has opened by [^<]+, Moi sends back to you by itself\./)
    expect(html).not.toContain('If nobody opens it by')
  })

  it.each(CHAINS)('while its own chain keeper is not known to work, a covered row says the sender can bring it back, on chain %i', (chainId) => {
    // The other chain working says nothing about this one.
    keepers.answer = keepersWorkingOn(chainId === 8453 ? 56 : 8453)
    const personal = drawAny(sent(chainId), v3Read(chainId, snapshot('Open')))
    expect(personal).toMatch(/If nobody opens it by [^<]+, you can bring it back from Your gifts\./)
    expect(personal).not.toContain('by itself')
    const drop = drawAny(sent(chainId, { people: 5, usdcIn: '25000000', claimKey: null }), v3Read(chainId, snapshot('Open', { slots: 5, claimed: 2 })))
    expect(drop).toMatch(/Whatever nobody has opened by [^<]+, you can bring back from Your gifts\./)
    expect(drop).not.toContain('by itself')
    // The $0.50 floor still holds on top: a gift Moi does not cover gets neither line.
    keepers.answer = null
    const small = drawAny(sent(chainId, { usdcIn: '400000' }), v3Read(chainId, snapshot('Open')))
    expect(small).not.toContain('If nobody opens it by')
  })

  it.each(CHAINS)('gas_not_sponsored falls back to the wallet way with its fee line, on chain %i', async (chainId) => {
    const html = drawRow(chainId, sent(chainId), snapshot('Open'), { fellBack: true })
    expect(html).toContain(asHtml(VAULT_SENT_WORDS.notSponsored))
    expect(html).toContain(`>${TAKE_BACK_WORDS.decline.offer}</button>`)
    expect(html).toContain(`Your wallet opens and pays a small ${coinOf(chainId)} fee.`)
    expect(html).not.toContain('Moi pays the fee')

    const posted = serve(refused('gas_not_sponsored'))
    const place = need(placeOf(sent(chainId)))
    const result = await runMoiHandBack({ place, claimKey: KEY, sender: SENDER })
    expect(result).toEqual({ kind: 'not_sponsored' })
    expect(posted).toHaveLength(1)
    expect(posted[0]?.path).toBe(chainId === 8453 ? '/api/base/decline' : '/api/bnb/decline')
  })

  it('offers the wallet way from the start for a gift Moi does not cover, with the same line', () => {
    const html = drawAny(sent(8453, { usdcIn: '400000' }), v3Read(8453, snapshot('Open')))
    expect(html).toContain(asHtml(VAULT_SENT_WORDS.notSponsored))
    expect(html).toContain('Your wallet opens and pays a small ETH fee.')
    expect(html).not.toContain('Moi pays the fee')
  })

  it.each(CHAINS)('no key offers take back from the sending wallet with the no-link line, on chain %i', (chainId) => {
    const record = sent(chainId, { claimKey: null })
    const html = drawAny(record, v3Read(chainId, snapshot('Open')))
    expect(html).toContain(asHtml(VAULT_SENT_WORDS.noKey))
    expect(html).toContain("This browser doesn&#x27;t hold this gift&#x27;s link, so only the wallet that sent it can take it back.")
    expect(html).toContain(`>${TAKE_BACK_WORDS.decline.offer}</button>`)
    expect(html).toContain(`Your wallet opens and pays a small ${coinOf(chainId)} fee.`)
    expect(html).not.toContain('Moi pays the fee')
    expect(html.indexOf(asHtml(VAULT_SENT_WORDS.noKey))).toBeLessThan(html.indexOf('Take it back</button>'))
    const { call, must } = walletBack('take_back', need(placeOf(record)), SENDER)
    expect(call).toEqual(takeBackCall(chainId, vaultOf(chainId), 41n))
    expect(must).toBe(SENDER)
  })

  it.each(CHAINS)('a drop offers close, and only the sending wallet can send it, on chain %i', (chainId) => {
    const drop = snapshot('Open', { slots: 5, claimed: 2 })
    const record = sent(chainId, { people: 5, usdcIn: '25000000', claimKey: null })
    const html = drawAny(record, v3Read(chainId, drop))
    expect(html).toContain('2 of 5 opened')
    expect(html).toContain(`>${TAKE_BACK_WORDS.close.offer}</button>`)
    expect(html).toContain(`Your wallet opens and pays a small ${coinOf(chainId)} fee.`)
    expect(html).not.toContain(`>${TAKE_BACK_WORDS.decline.offer}</button>`)
    expect(html).not.toContain(asHtml(VAULT_SENT_WORDS.noKey))
    expect(html).toContain('This browser no longer holds this gift&#x27;s link.')
    const asking = drawRow(chainId, record, drop, { back: { step: 'asking' } })
    expect(asking).toContain(asHtml(TAKE_BACK_WORDS.close.ask))
    expect(asking).toContain(`>${TAKE_BACK_WORDS.close.yes}</button>`)
    const { call, must } = walletBack('close', need(placeOf(record)), SENDER)
    expect(call).toEqual(closeCall(chainId, vaultOf(chainId), 41n))
    expect(must).toBe(SENDER)
  })

  it.each(CHAINS)('an expired gift offers refund to any wallet, on chain %i', (chainId) => {
    const late = snapshot('Open', {}, EXPIRY + 5n)
    const record = sent(chainId, { claimKey: null })
    const html = drawAny(record, v3Read(chainId, late))
    expect(html).toContain('Ran out')
    expect(html).toContain(`>${VAULT_TAKE_BACK_WORDS.refund.offer}</button>`)
    expect(html).toContain(`Your wallet opens and pays a small ${coinOf(chainId)} fee.`)
    expect(html).not.toContain('If nobody opens it by')
    const asking = drawRow(chainId, record, late, { back: { step: 'asking' } })
    expect(asking).toContain(asHtml(VAULT_TAKE_BACK_WORDS.refund.ask))
    expect(asking).toContain(`>${VAULT_TAKE_BACK_WORDS.refund.yes}</button>`)
    const { call, must } = walletBack('refund', need(placeOf(record)), SENDER)
    expect(call).toEqual(refundCall(chainId, vaultOf(chainId), 41n))
    expect(must).toBeNull()
  })

  it('an expired gift whose key is held still offers Moi to hand it back first, then the wallet refund', () => {
    const late = snapshot('Open', {}, EXPIRY + 5n)
    const first = drawRow(8453, sent(8453), late)
    expect(first).toContain(`>${TAKE_BACK_WORDS.decline.offer}</button>`)
    expect(first).toContain('Moi pays the fee. No wallet opens.')
    const second = drawRow(8453, sent(8453), late, { fellBack: true })
    expect(second).toContain(`>${VAULT_TAKE_BACK_WORDS.refund.offer}</button>`)
    expect(second).toContain('Your wallet opens and pays a small ETH fee.')
  })

  it('offers nothing once the gift has ended, and says what ended it', () => {
    const taken = drawAny(sent(8453, { claimKey: null, final: 'taken_back' }), v3Read(8453, snapshot('TakenBack')))
    expect(taken).toContain('Taken back')
    expect(taken).toContain(asHtml(VAULT_SENT_WORDS.takenBack))
    expect(taken).toContain('You took this gift back. The stock is in your wallet.')
    expect(taken).toContain('Remove from this list')
    expect(taken).not.toContain('Moi pays the fee')
    expect(taken).not.toContain('Your wallet opens')
    expect(taken).not.toContain('Take it back</button>')
    const opened = drawAny(sent(56, { claimKey: null, final: 'claimed' }), v3Read(56, snapshot('Claimed', { claimed: 1 })))
    expect(opened).toContain('Opened')
    expect(opened).not.toContain(VAULT_SENT_WORDS.takenBack)
  })

  it('says a take-back that the vault has not yet confirmed is not done', () => {
    expect(drawRow(8453, sent(8453), snapshot('Open'), { back: { step: 'confirming' } })).toContain(VAULT_SENT_WORDS.confirming)
    const unseen = drawRow(8453, sent(8453), snapshot('Open'), { back: { step: 'said', text: VAULT_SENT_WORDS.notConfirmed, alert: false } })
    expect(unseen).toContain('Sent, but not confirmed yet. Reload in a minute.')
    expect(unseen).not.toContain(VAULT_SENT_WORDS.takenBack)
    expect(unseen).not.toContain('Take it back</button>')
    const confirmed = drawRow(8453, sent(8453, { claimKey: null }), snapshot('Open'), { back: { step: 'ended', final: 'taken_back' } })
    expect(confirmed).toContain('You took this gift back. The stock is in your wallet.')
  })

  it('says the chain did not answer, and no gift from this wallet, in the words the older rows use', () => {
    expect(drawAny(sent(8453), undefined)).toContain('The chain did not answer for this one. Look again in a minute.')
    const stranger = drawAny(sent(8453), v3Read(8453, snapshot('Open', { sender: OTHER })))
    expect(stranger).toContain('The chain shows no gift with this number from this wallet.')
    expect(stranger).toContain('Remove from this list')
    expect(stranger).not.toContain('Take it back</button>')
  })
})

describe('when Moi does not hand a gift back, the sending wallet still can', () => {
  // A personal gift Moi covers: $1 for one person, its key in this browser, so Moi's hand-back is offered first.
  const covered = (chainId: VaultChainId) => sent(chainId, { usdcIn: '1000000', people: 1 })
  const FELL_BACK = 'Your wallet can take it back instead.'

  async function askMoi(chainId: VaultChainId, onChanged: () => void = noop) {
    const row = tapRow(chainId, covered(chainId), snapshot('Open'), onChanged)
    expect(row.html()).toContain('Moi pays the fee. No wallet opens.')
    await row.tap(TAKE_BACK_WORDS.decline.offer)
    await row.tap(TAKE_BACK_WORDS.decline.yes)
    return row
  }

  it("keeps Moi's refusal on screen, offers the sending wallet under it, and reads the gift again", async () => {
    vi.mocked(requestVaultDecline).mockResolvedValueOnce({ kind: 'refused', code: 'relay_failed:daily_cap' })
    const onChanged = vi.fn()
    const row = await askMoi(8453, onChanged)
    const html = row.html()
    const refusal = declineRefusal('relay_failed:daily_cap').text
    expect(alertsIn(html)).toEqual([asHtml(refusal)])
    expect(html).toContain(FELL_BACK)
    expect(html).toContain(`>${TAKE_BACK_WORDS.decline.offer}</button>`)
    expect(html).toContain('Your wallet opens and pays a small ETH fee.')
    expect(html).not.toContain('Moi pays the fee')
    expect(html).not.toContain(asHtml(VAULT_SENT_WORDS.notSponsored))
    expect(html.indexOf(asHtml(refusal))).toBeLessThan(html.indexOf(FELL_BACK))
    expect(html.indexOf(FELL_BACK)).toBeLessThan(html.indexOf(`>${TAKE_BACK_WORDS.decline.offer}</button>`))
    expect(onChanged).toHaveBeenCalledTimes(1)

    await row.tap(TAKE_BACK_WORDS.decline.offer)
    await row.tap(TAKE_BACK_WORDS.decline.yes)
    expect(row.wallet()).toEqual({ call: takeBackCall(8453, BASE_V3, 41n), must: SENDER })
  })

  it('offers the sending wallet when Moi never answers, and nothing once the gift reads as no longer open', async () => {
    vi.mocked(requestVaultDecline).mockResolvedValueOnce({ kind: 'unreachable' })
    const onChanged = vi.fn()
    const row = await askMoi(8453, onChanged)
    const html = row.html()
    expect(alertsIn(html)).toEqual([asHtml(BACK_LOST_TOUCH.text)])
    expect(html).toContain(FELL_BACK)
    expect(html).toContain(`>${TAKE_BACK_WORDS.decline.offer}</button>`)
    expect(html).toContain('Your wallet opens and pays a small ETH fee.')
    expect(onChanged).toHaveBeenCalledTimes(1)

    row.reread(snapshot('Claimed', { claimed: 1 }))
    const after = row.html()
    expect(after).not.toContain(`>${TAKE_BACK_WORDS.decline.offer}</button>`)
    expect(after).not.toContain('Your wallet opens')
    expect(after).not.toContain(FELL_BACK)
  })

  it('names the BNB fee when the fallback is on BNB Chain', async () => {
    vi.mocked(requestVaultDecline).mockResolvedValueOnce({ kind: 'refused', code: 'relay_failed:daily_cap' })
    const row = await askMoi(56)
    const html = row.html()
    expect(alertsIn(html)).toEqual([asHtml(declineRefusal('relay_failed:daily_cap').text)])
    expect(html).toContain(FELL_BACK)
    expect(html).toContain(`>${TAKE_BACK_WORDS.decline.offer}</button>`)
    expect(html).toContain('Your wallet opens and pays a small BNB fee.')
    await row.tap(TAKE_BACK_WORDS.decline.offer)
    await row.tap(TAKE_BACK_WORDS.decline.yes)
    expect(row.wallet()).toEqual({ call: takeBackCall(56, BNB_V3, 41n), must: SENDER })
  })

  it('keeps the not-confirmed words when Moi sent the hand-back and the page could not see it land, and offers the sending wallet under them', async () => {
    vi.mocked(requestVaultDecline).mockResolvedValueOnce({ kind: 'relayed', hash: TX })
    vi.mocked(confirmVaultDecline).mockResolvedValueOnce({ kind: 'not_seen' })
    const onChanged = vi.fn()
    const row = await askMoi(8453, onChanged)
    const html = row.html()
    const unseen = 'Sent, but not confirmed yet. Reload in a minute.'
    const offer = `>${TAKE_BACK_WORDS.decline.offer}</button>`
    expect(html).toContain(unseen)
    expect(html).toContain(FELL_BACK)
    expect(html).toContain(offer)
    expect(html).toContain('Your wallet opens and pays a small ETH fee.')
    expect(html).not.toContain('Moi pays the fee')
    expect(html).not.toContain(asHtml(VAULT_SENT_WORDS.notSponsored))
    expect(alertsIn(html)).toEqual([])
    expect(html.indexOf(unseen)).toBeLessThan(html.indexOf(FELL_BACK))
    expect(html.indexOf(FELL_BACK)).toBeLessThan(html.indexOf(offer))
    expect(onChanged).toHaveBeenCalledTimes(1)

    // The wallet part runs the call unsent before any wallet opens, so a hand-back that did land meanwhile stops there
    // on GiftNotOpen (sentWallet.test.ts).
    await row.tap(TAKE_BACK_WORDS.decline.offer)
    expect(row.html()).toContain(unseen)
    await row.tap(TAKE_BACK_WORDS.decline.yes)
    expect(row.wallet()).toEqual({ call: takeBackCall(8453, BASE_V3, 41n), must: SENDER })

    // Once a read shows the hand-back landed, the row offers nothing and the words go with the offer.
    row.reread(snapshot('Declined'))
    expect(row.html()).not.toContain(unseen)
    expect(row.html()).not.toContain(offer)
  })

  it('still says Moi does not cover a gift this small, and offers the sending wallet, on gas_not_sponsored', async () => {
    vi.mocked(requestVaultDecline).mockResolvedValueOnce({ kind: 'refused', code: 'gas_not_sponsored' })
    const html = (await askMoi(8453)).html()
    expect(html).toContain(asHtml(VAULT_SENT_WORDS.notSponsored))
    expect(html).toContain(`>${TAKE_BACK_WORDS.decline.offer}</button>`)
    expect(html).toContain('Your wallet opens and pays a small ETH fee.')
    expect(html).not.toContain('Moi pays the fee')
    expect(alertsIn(html)).toEqual([])
  })
})

describe('removing a row from the list', () => {
  it('takes away the version 3 gift and leaves the gift of the first vault with the same number', () => {
    const held = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: (name: string) => held.get(name) ?? null, setItem: (name: string, value: string) => void held.set(name, value), removeItem: (name: string) => void held.delete(name) })
    const first = sent(8453, { final: 'claimed', claimKey: null })
    const { vault: _vault, ...unnamed } = first
    const v3 = sent(8453, { final: 'taken_back', claimKey: null })
    held.set('moi:sent', JSON.stringify([unnamed, v3]))
    expect(listSent().map(sentGiftKey)).toEqual(expect.arrayContaining([`8453:${BASE_FIRST}:41`, `8453:${BASE_V3}:41`]))
    expect(removeFromList(v3)).toBe(true)
    expect(listSent().map(sentGiftKey)).toEqual([`8453:${BASE_FIRST}:41`])
  })
})

describe("a take-back counts only after the vault's event", () => {
  type Log = Readonly<{ address: Address; topics: Hex[]; data: Hex }>

  function eventLog(chainId: VaultChainId, address: Address, eventName: string, args: Record<string, unknown>): Log {
    const event = abiOf(chainId).find((item): item is AbiEvent => item.type === 'event' && item.name === eventName)
    if (event === undefined) throw new Error(`The ABI has no event ${eventName}.`)
    const indexed = Object.fromEntries(event.inputs.filter((input) => input.indexed).map((input) => [input.name, args[input.name ?? '']]))
    const plain = event.inputs.filter((input) => !input.indexed)
    return {
      address,
      topics: encodeEventTopics({ abi: [event], eventName, args: indexed } as never) as Hex[],
      data: encodeAbiParameters(plain, plain.map((input) => args[input.name ?? ''])),
    }
  }

  const backLog = (chainId: VaultChainId, address: Address, eventName: string, patch: Record<string, unknown> = {}) =>
    eventLog(chainId, address, eventName, { giftId: 41n, sender: SENDER, amount: 2n * ONE, unclaimedSlots: 1, ...patch })

  const readerWith = (logs: readonly Log[], status: 'success' | 'reverted' = 'success'): VaultReader =>
    ({ waitForTransactionReceipt: async () => ({ status, blockNumber: 7n, logs }) }) as unknown as VaultReader

  const place = (chainId: VaultChainId): VaultPlace => need(placeOf(sent(chainId)))

  it.each([
    [8453, 'take_back', 'GiftTakenBack'],
    [8453, 'close', 'DropClosed'],
    [8453, 'refund', 'GiftRefunded'],
    [56, 'take_back', 'GiftTakenBack'],
    [56, 'close', 'DropClosed'],
    [56, 'refund', 'GiftRefunded'],
  ] as const)('chain %i: %s is done on the vault\'s own %s for this gift and sender', async (chainId, way, event) => {
    const vault = vaultOf(chainId)
    expect(await confirmWalletBack({ way, place: place(chainId), sender: SENDER, hash: TX, reader: readerWith([backLog(chainId, vault, event)]) })).toBe('confirmed')
  })

  it.each([
    ['an event another contract wrote', (chainId: VaultChainId) => [backLog(chainId, OTHER, 'GiftTakenBack')]],
    ['an event the first vault wrote', (chainId: VaultChainId) => [backLog(chainId, chainId === 8453 ? BASE_FIRST : BNB_VAULT, 'GiftTakenBack')]],
    ['the event of another gift', (chainId: VaultChainId) => [backLog(chainId, vaultOf(chainId), 'GiftTakenBack', { giftId: 42n })]],
    ['the event for another sender', (chainId: VaultChainId) => [backLog(chainId, vaultOf(chainId), 'GiftTakenBack', { sender: OTHER })]],
    ['a different event of the same vault (DropClosed)', (chainId: VaultChainId) => [backLog(chainId, vaultOf(chainId), 'DropClosed')]],
    ['a hand-back event (GiftDeclined)', (chainId: VaultChainId) => [backLog(chainId, vaultOf(chainId), 'GiftDeclined')]],
    ['no log at all', () => []],
  ])('is not done for %s, though the transaction did not revert', async (_, logs) => {
    for (const chainId of CHAINS) {
      expect(await confirmWalletBack({ way: 'take_back', place: place(chainId), sender: SENDER, hash: TX, reader: readerWith(logs(chainId)) })).toBe('unseen')
    }
  })

  it('counts a refund only on GiftRefunded and a close only on DropClosed', async () => {
    const taken = readerWith([backLog(8453, BASE_V3, 'GiftTakenBack')])
    expect(await confirmWalletBack({ way: 'refund', place: place(8453), sender: SENDER, hash: TX, reader: taken })).toBe('unseen')
    expect(await confirmWalletBack({ way: 'close', place: place(8453), sender: SENDER, hash: TX, reader: taken })).toBe('unseen')
  })

  it('says failed for a transaction mined and undone, and unseen when no receipt comes', async () => {
    expect(await confirmWalletBack({ way: 'take_back', place: place(56), sender: SENDER, hash: TX, reader: readerWith([], 'reverted') })).toBe('failed')
    const waiting = { waitForTransactionReceipt: () => Promise.reject(new Error('timed out')) } as unknown as VaultReader
    expect(await confirmWalletBack({ way: 'take_back', place: place(56), sender: SENDER, hash: TX, reader: waiting })).toBe('unseen')
  })

  it("counts Moi's paid hand-back only on the vault's own GiftDeclined", async () => {
    for (const chainId of CHAINS) {
      const run = (logs: readonly Log[]) => runMoiHandBack({ place: place(chainId), claimKey: KEY, sender: SENDER, reader: readerWith(logs) })
      serve(relayed)
      expect(await run([backLog(chainId, vaultOf(chainId), 'GiftDeclined')])).toEqual({ kind: 'confirmed' })
      expect(await run([backLog(chainId, vaultOf(chainId), 'GiftTakenBack')])).toEqual({ kind: 'unseen' })
      expect(await run([backLog(chainId, OTHER, 'GiftDeclined')])).toEqual({ kind: 'unseen' })
      expect(await run([backLog(chainId, vaultOf(chainId), 'GiftDeclined', { sender: OTHER })])).toEqual({ kind: 'unseen' })
      expect(await run([])).toEqual({ kind: 'unseen' })
    }
  })

  it('says the hand-back was turned down when it was mined and undone', async () => {
    serve(relayed)
    const result = await runMoiHandBack({ place: place(8453), claimKey: KEY, sender: SENDER, reader: readerWith([], 'reverted') })
    expect(result).toEqual({ kind: 'refused', text: declineRefusal('relay_failed:reverted').text })
  })

  it('moves to confirming between the reply and the vault\'s event', async () => {
    serve(relayed)
    const steps: string[] = []
    await runMoiHandBack({ place: place(8453), claimKey: KEY, sender: SENDER, onConfirming: () => steps.push('confirming'), reader: readerWith([]) })
    expect(steps).toEqual(['confirming'])
  })
})

type Posted = { path: string; body: Record<string, unknown> }
type Reply = Readonly<{ status: number; body: unknown }>

/** Answers each post with the next reply in the list, and the last one for every post after that. */
function serve(...replies: Reply[]) {
  const posted: Posted[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit) => {
      posted.push({ path, body: JSON.parse(String(init.body)) as Record<string, unknown> })
      const reply = replies[Math.min(posted.length, replies.length) - 1]
      if (reply === undefined) throw new Error('The test gave the stand-in server no reply.')
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } })
    }),
  )
  return posted
}

const relayed: Reply = { status: 200, body: { kind: 'relayed', hash: TX } }
const refused = (code: string, status = 409): Reply => ({ status, body: { kind: 'refused', code } })

describe("Moi's paid hand-back", () => {
  const place = need(placeOf(sent(8453)))

  it('posts exactly the decline route\'s keys, with the key signing in the browser', async () => {
    for (const chainId of CHAINS) {
      const posted = serve(refused('rate_limited', 429))
      await runMoiHandBack({ place: need(placeOf(sent(chainId))), claimKey: KEY, sender: SENDER })
      expect(Object.keys(posted[0]?.body ?? {}).sort()).toEqual(['chainId', 'giftId', 'keySignature', 'vault'])
      expect(posted[0]?.body).toMatchObject({ chainId, vault: vaultOf(chainId), giftId: '41' })
      expect(JSON.stringify(posted[0]?.body)).not.toContain(KEY.slice(2))
    }
  })

  it("shows the server's refusal as its own words, and says when it never heard back", async () => {
    serve(refused('gift_not_open'))
    expect(await runMoiHandBack({ place, claimKey: KEY, sender: SENDER })).toEqual({ kind: 'refused', text: declineRefusal('gift_not_open').text })
    serve(refused('relay_failed:simulation_failed'))
    expect(await runMoiHandBack({ place, claimKey: KEY, sender: SENDER })).toEqual({ kind: 'refused', text: declineRefusal('relay_failed:simulation_failed').text })
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))))
    const lost = await runMoiHandBack({ place, claimKey: KEY, sender: SENDER })
    expect(lost.kind === 'refused' && lost.text.startsWith('This page lost touch with Moi')).toBe(true)
  })
})

describe('the wallet part names a version 3 revert with that vault\'s own errors', () => {
  const call = { to: BASE_V3, data: '0x1234' as Hex }
  const failing = (data: unknown) => ({
    call: async () => {
      throw new BaseError('The call was undone.', { cause: { data } as never })
    },
  })

  it.each([
    [8453, 'NotSender', encodeErrorResult({ abi: b20GiftVaultAbi, errorName: 'NotSender' })],
    [56, 'GiftExpired', encodeErrorResult({ abi: bStockGiftVaultAbi, errorName: 'GiftExpired' })],
    [8453, 'NoPool', encodeErrorResult({ abi: b20GiftVaultAbi, errorName: 'NoPool' })],
    [56, 'StockShort', encodeErrorResult({ abi: bStockGiftVaultAbi, errorName: 'StockShort' })],
  ] as const)('on chain %i it names %s', async (chainId, name, data) => {
    expect(await vaultRevertNamer(chainId, failing(data))('0x96e854abddc5c618ca843956d1303017b586ab75', call, 9n)).toBe(name)
  })

  it("never reads an error with the other chain's ABI", async () => {
    const baseOnly = encodeErrorResult({ abi: b20GiftVaultAbi, errorName: 'NoPool' })
    const bnbOnly = encodeErrorResult({ abi: bStockGiftVaultAbi, errorName: 'StockShort' })
    expect(await vaultRevertNamer(56, failing(baseOnly))(SENDER, call, 9n)).toBeUndefined()
    expect(await vaultRevertNamer(8453, failing(bnbOnly))(SENDER, call, 9n)).toBeUndefined()
  })

  it('says nothing when the call would now succeed or the error is not readable, and the row falls back to its plain words', async () => {
    expect(await vaultRevertNamer(8453, { call: async () => ({ data: '0x' }) })(SENDER, call, 9n)).toBeUndefined()
    expect(await vaultRevertNamer(8453, failing('0xdeadbeef'))(SENDER, call, 9n)).toBeUndefined()
    expect(await vaultRevertNamer(8453, failing('not hex'))(SENDER, call, 9n)).toBeUndefined()
    expect(vaultBackRevertWords(undefined)).toBe('The chain turned that down. Nothing changed.')
    expect(vaultBackRevertWords('NotSender')).toBe('Only the wallet that sent this gift can take it back.')
  })
})

describe('old rows name their gift in visible text', () => {
  const oldBase = (patch: Partial<SentGift> = {}): SentGift => {
    const { vault: _vault, ...rest } = sent(8453, { giftId: '14', ...patch })
    return rest
  }
  const oldBnb = (patch: Partial<SentGift> = {}): SentGift => {
    const { vault: _vault, ...rest } = sent(56, { giftId: '14', ticker: 'NVDAB', ...patch })
    return rest
  }
  const baseRead = (chainNow = NOW): ChainReading => ({
    chain: 'base',
    readings: {
      vault: BASE_FIRST,
      chainNow,
      byId: new Map([['14', { gift: { token: STOCK, sender: SENDER, claimKey: OTHER, gateToken: ZERO, amountPerSlot: 1n, gateMin: 0n, opensAt: 0n, expiry: EXPIRY, slots: 1, claimed: 0, state: 1, sealedNote: '0x' }, sharesPerSlot: null, decimals: null }]]),
    } as never,
  })
  const bnbRead = (): ChainReading => ({ chain: 'bnb', readings: { vault: BNB_VAULT, chainNow: NOW, byId: new Map([['14', { token: STOCK, sender: SENDER, claimKey: OTHER, expiry: EXPIRY, state: 'Open', amount: 1n, sealedNote: '0x' }]]) } as never })

  it('old rows show the gift label as visible text', () => {
    for (const html of [drawAny(oldBase(), baseRead()), drawAny(oldBnb(), bnbRead())]) {
      expect(html).toMatch(/<p class="sent-name">Gift 14 · NVIDIA \((NVDA|NVDAB)\)<span class="sent-chip"/)
      expect(html).not.toMatch(/aria-hidden="true">[^<]*Gift 14/)
      expect(html).toContain('<span class="sent-ticker" aria-hidden="true">')
    }
  })

  it('names a record that kept only a name, only a ticker or neither, and never leaves the number out', () => {
    expect(drawAny(oldBase({ ticker: '' }), baseRead())).toContain('Gift 14 · NVIDIA<')
    expect(drawAny(oldBase({ name: '' }), baseRead())).toContain('Gift 14 · NVDA<')
    expect(drawAny(oldBase({ name: '', ticker: '' }), baseRead())).toContain('Gift 14 · A stock<')
    expect(drawAny(oldBnb({ name: '', ticker: '' }), undefined)).toContain('Gift 14 · A stock<')
    expect(giftLabel({ giftId: '14', name: 'NVIDIA', ticker: 'NVDA' })).toBe('Gift 14 · NVIDIA (NVDA)')
  })

  it('keeps the older rows\' own lines, so the first vaults still say what they said before', () => {
    keepers.answer = keepersWorkingOn(8453)
    const base = drawAny(oldBase(), baseRead())
    expect(base).toContain('After that, what is left comes back to your wallet by itself.')
    expect(base).not.toContain('Moi pays the fee')
    expect(drawAny(oldBnb(), bnbRead())).toMatch(/Waits until .+\. After that you can take it back here\./)
  })

  it('an old Base gift that ran out says it comes back by itself while the Base keeper works, and never promises a day', () => {
    keepers.answer = keepersWorkingOn(8453)
    const ranOut = drawAny(oldBase(), baseRead(EXPIRY + 5n))
    expect(ranOut).toContain('It comes back to the wallet that sent it by itself.</p>')
    expect(ranOut).not.toContain('within a day')
  })

  it('an old Base row promises nothing by itself while the Base keeper is not known to work', () => {
    keepers.answer = keepersWorkingOn(56)
    const waiting = drawAny(oldBase(), baseRead())
    expect(waiting).toMatch(/Waits until [^<]+\. After that, you can bring back what is left from Your gifts\.<\/p>/)
    expect(waiting).not.toContain('by itself')
    const ranOut = drawAny(oldBase(), baseRead(EXPIRY + 5n))
    expect(ranOut).toContain('You can bring it back to the wallet that sent it.</p>')
    expect(ranOut).not.toContain('by itself')
  })

  it('asks before bringing back an old Base gift that ran out in the words that fit its keeper', () => {
    // The row's first state is held at "asking", as a tap on "Bring it back now" leaves it.
    const asking = () => {
      held.cells = [{ value: { step: 'asking' } }]
      held.at = 0
      try {
        return drawAny(oldBase(), baseRead(EXPIRY + 5n))
      } finally {
        held.cells = null
      }
    }
    keepers.answer = keepersWorkingOn(8453)
    expect(asking()).toContain(`<p>${asHtml(TAKE_BACK_WORDS.refund.ask)}</p>`)
    keepers.answer = null
    const notKnown = asking()
    expect(notKnown).toContain('<p>This gift ran out of time. Bring its shares back to the wallet that sent it? Any wallet can do this by paying the network fee.</p>')
    expect(notKnown).not.toContain('by itself')
  })

  it('draws a record that names a first vault as an older row, and one that names a version 3 vault as a new row', () => {
    keepers.answer = keepersWorkingOn(8453)
    const first = drawAny(oldBase({ vault: BASE_FIRST }), baseRead())
    expect(first).toContain('After that, what is left comes back to your wallet by itself.')
    const v3 = drawAny(sent(8453, { giftId: '41' }), v3Read(8453, snapshot('Open')))
    expect(v3).not.toContain('After that, what is left comes back to your wallet by itself.')
    expect(v3).toContain('Moi pays the fee. No wallet opens.')
  })
})
