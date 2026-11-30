// Not covered here: a click, a wallet, a live node, Moi's routes, or what React does between renders. This suite has
// no browser, so the steps the send page runs around a stopped gift are run on their own, as the page runs them,
// with recoverNow stood in by a promise answered by hand, and the stop is drawn with a static render. These tests
// prove that a late answer about one gift never changes the screen of another, and that a BNB send that finds the
// wallet short leaves its words on the page without the Send panel beside them.
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Address, Hex } from 'viem'
import { describe, expect, it, vi } from 'vitest'
import { IDLE_BUY, foundIsShown, holdsFor, lookAfterStop, settleShort, stoppedBuy, type Buy, type BuyNaming, type HoldsRead, type LatePage } from '../src/components/send/SendWallet.tsx'
import { StoppedBuy } from '../src/components/send/SendPanels.tsx'
import { BNB_AFFORD_WORDS } from '../src/lib/bnbSendWords.ts'
import type { RefusalWords } from '../src/lib/claimWords.ts'
import { buyStopText, type BuyLinked } from '../src/lib/sendBuy.ts'
import { currentVaultOn } from '../src/lib/vaults.ts'

// The page signs in through Privy, which needs a browser; nothing here reaches it.
vi.mock('@privy-io/react-auth', () => ({ usePrivy: () => ({ ready: true }) }))
vi.mock('@/components/wallet/OwnWallet.tsx', () => ({ OwnWallet: ({ children }: { children?: ReactNode }) => children }))
vi.mock('@/components/wallet/usePayingWallet.ts', () => ({ usePayingWallet: () => ({}) }))
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => createElement('a', { href }, children),
}))

// Vitest here has no "@/" alias, so each module the page imports that way is handed the real file by its own path.
vi.mock('@/lib/autoCheck.ts', () => import('../src/lib/autoCheck.ts'))
vi.mock('@/lib/bnbAfford.ts', () => import('../src/lib/bnbAfford.ts'))
vi.mock('@/lib/bnbBuyRun.ts', () => import('../src/lib/bnbBuyRun.ts'))
vi.mock('@/lib/bnbBuyWords.ts', () => import('../src/lib/bnbBuyWords.ts'))
vi.mock('@/lib/bnbChain.ts', () => import('../src/lib/bnbChain.ts'))
vi.mock('@/lib/bnbSendRun.ts', () => import('../src/lib/bnbSendRun.ts'))
vi.mock('@/lib/bnbSendWords.ts', () => import('../src/lib/bnbSendWords.ts'))
vi.mock('@/lib/buyPorts.ts', () => import('../src/lib/buyPorts.ts'))
vi.mock('@/lib/buyRun.ts', () => import('../src/lib/buyRun.ts'))
vi.mock('@/lib/buyWords.ts', () => import('../src/lib/buyWords.ts'))
vi.mock('@/lib/giftLink.ts', () => import('../src/lib/giftLink.ts'))
vi.mock('@/lib/giftRead.ts', () => import('../src/lib/giftRead.ts'))
vi.mock('@/lib/giftView.ts', () => import('../src/lib/giftView.ts'))
vi.mock('@/lib/newcomerSteps.ts', () => import('../src/lib/newcomerSteps.ts'))
vi.mock('@/lib/sendBuy.ts', () => import('../src/lib/sendBuy.ts'))
vi.mock('@/lib/sendPorts.ts', () => import('../src/lib/sendPorts.ts'))
vi.mock('@/lib/sendRecovery.ts', () => import('../src/lib/sendRecovery.ts'))
vi.mock('@/lib/sendRun.ts', () => import('../src/lib/sendRun.ts'))
vi.mock('@/lib/sendTerms.ts', () => import('../src/lib/sendTerms.ts'))
vi.mock('@/lib/sendWords.ts', () => import('../src/lib/sendWords.ts'))
vi.mock('@/lib/sentGifts.ts', () => import('../src/lib/sentGifts.ts'))
vi.mock('@/lib/sponsor.ts', () => import('../src/lib/sponsor.ts'))
vi.mock('@/lib/vaults.ts', () => import('../src/lib/vaults.ts'))
vi.mock('@/lib/walletFault.ts', () => import('../src/lib/walletFault.ts'))
vi.mock('@/lib/walletPort.ts', () => import('../src/lib/walletPort.ts'))

const BASE_VAULT = currentVaultOn(8453)?.address as Address
const KEY_A: Hex = `0x${'a1'.repeat(32)}`
const KEY_B: Hex = `0x${'b2'.repeat(32)}`
const LINK_A = `https://moigift.site/g/base/${BASE_VAULT}/12#gift-a`
const GIFT_A: BuyLinked = { kind: 'linked', chainId: 8453, chain: 'Base', vault: BASE_VAULT, giftId: 12n, link: LINK_A, kept: true, people: 1, hold: null }
const WORDS_A = buyStopText({ reason: 'not_read_back' })
const WORDS_B = buyStopText({ reason: 'proof_refused' })

const naming = (name: string, chainId: BuyNaming['chainId'] = 8453): BuyNaming => ({ chainId, chain: chainId === 56 ? 'BNB Chain' : 'Base', name, dollars: '$5', total: 5_000_000n, people: 1 })
const sending = (of: BuyNaming, claimKey: Hex): Buy => ({ ...of, phase: 'sending', lines: null, claimKey })

// The page's buy as the component holds it, with recoverNow answered by hand.
function page() {
  const held = { screen: IDLE_BUY as Buy, answer: (_found: BuyLinked | null) => undefined as void }
  const late: LatePage = { now: () => held.screen, show: (linked) => void (held.screen = { ...linked, phase: 'linked' }) }
  const recover = vi.fn(
    () =>
      new Promise<BuyLinked | null>((resolve) => {
        held.answer = resolve
      }),
  )
  return { held, late, recover }
}

// Gift `name` stops with `words` on the page, as stopWith leaves it.
const stop = (held: { screen: Buy }, of: BuyNaming, claimKey: Hex, words: string) => {
  held.screen = sending(of, claimKey)
  held.screen = stoppedBuy(held.screen, of, claimKey, words)
}

const drawn = (screen: Buy): string => (screen.phase === 'stopped' ? renderToStaticMarkup(createElement(StoppedBuy, { words: screen.words, onBack: () => undefined })) : `linked:${screen.phase === 'linked' ? screen.link : ''}`)

describe('a late answer after a stop', () => {
  it("a late found answer for gift A leaves gift B's stop on screen", async () => {
    const { held, late, recover } = page()
    stop(held, naming('Apple'), KEY_A, WORDS_A)
    const looking = lookAfterStop(8453, KEY_A, late, recover)
    expect(recover).toHaveBeenCalledWith(8453, KEY_A)
    // Back, then gift B stops at the ownership signature, before A's answer comes.
    held.screen = IDLE_BUY
    stop(held, naming('Nvidia'), KEY_B, WORDS_B)
    held.answer(GIFT_A)
    await looking
    expect(held.screen).toMatchObject({ phase: 'stopped', claimKey: KEY_B, words: WORDS_B })
    const html = drawn(held.screen)
    expect(html).toContain(WORDS_B)
    expect(html).not.toContain(LINK_A)
  })

  it('a found answer still links the gift whose own stop is on screen', async () => {
    const { held, late, recover } = page()
    stop(held, naming('Apple'), KEY_A, WORDS_A)
    const looking = lookAfterStop(8453, KEY_A, late, recover)
    held.answer(GIFT_A)
    await looking
    expect(held.screen).toMatchObject({ phase: 'linked', giftId: 12n, link: LINK_A })
  })

  it('names the gift on screen by phase, key and chain together', () => {
    const stopped = stoppedBuy(sending(naming('Apple'), KEY_A), naming('Apple'), KEY_A, WORDS_A)
    expect(foundIsShown(stopped, 8453, KEY_A)).toBe(true)
    expect(foundIsShown(stopped, 8453, KEY_B)).toBe(false)
    expect(foundIsShown(stopped, 56, KEY_A)).toBe(false)
    expect(foundIsShown(sending(naming('Apple'), KEY_A), 8453, KEY_A)).toBe(false)
    expect(foundIsShown(IDLE_BUY, 8453, KEY_A)).toBe(false)
    expect(foundIsShown(stoppedBuy(IDLE_BUY, naming('Apple', 56), null, WORDS_A), 56, KEY_A)).toBe(false)
    expect(foundIsShown({ ...GIFT_A, phase: 'linked' }, 8453, KEY_A)).toBe(false)
  })
})

describe('a BNB send that finds the wallet short', () => {
  const HOLD_KEY = '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c|BNB Chain:NVDAB|5000000'

  it('shows the shortfall words with no Send panel beside them', () => {
    // The wallet read 'enough' just before Send, so the Send panel was on the page.
    const held: { refusal: RefusalWords | null; holds: HoldsRead | null; buy: Buy; priced: number } = {
      refusal: null,
      holds: { key: HOLD_KEY, answer: 'enough' },
      buy: sending(naming('Nvidia', 56), KEY_B),
      priced: 0,
    }
    expect(holdsFor(held.holds, HOLD_KEY)).toBe('enough')
    for (const answer of ['short_money', 'short_gas'] as const) {
      settleShort(answer, {
        setRefusal: (words) => void (held.refusal = words),
        setHolds: (holds) => void (held.holds = holds),
        setBuy: (buy) => void (held.buy = buy),
        priceAgain: () => void (held.priced += 1),
      })
      expect(held.refusal).toEqual({ text: BNB_AFFORD_WORDS[answer], again: true })
      // Send shows only on 'enough'; with no reading the page reads the wallet again before it offers Send.
      expect(holdsFor(held.holds, HOLD_KEY)).toBeNull()
      expect(held.buy).toBe(IDLE_BUY)
      held.holds = { key: HOLD_KEY, answer: 'enough' }
    }
    expect(held.priced).toBe(2)
  })
})
