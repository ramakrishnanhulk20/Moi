// Not covered here: a wallet, the price check, the stock lists, or how the page looks. The send page is drawn with a
// static render, its stock choice held by this file, and the keepers' health held here too. This file proves only the
// line under "How long it waits": it promises the shares come back only while the picked chain's keeper works, and
// otherwise says the sender can bring them back.
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SendPage } from '../src/components/send/SendPage.tsx'

const held = vi.hoisted(() => ({ chain: 'base' as 'base' | 'bnb' | null, keepers: null as unknown }))

// Next's own link needs the router around it, which a static render does not have. A plain anchor shows the same address.
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => createElement('a', { href }, children),
}))
// Vitest here has no "@/" alias, so each module the page imports that way is handed the real file by its own path.
vi.mock('@/components/gift/VMark.tsx', () => import('../src/components/gift/VMark.tsx'))
vi.mock('@/lib/autoCheck.ts', () => import('../src/lib/autoCheck.ts'))
vi.mock('@/lib/bnbSendWords.ts', () => import('../src/lib/bnbSendWords.ts'))
vi.mock('@/lib/chainChoice.ts', () => import('../src/lib/chainChoice.ts'))
vi.mock('@/lib/giftFigures.ts', () => import('../src/lib/giftFigures.ts'))
vi.mock('@/lib/sendTerms.ts', () => import('../src/lib/sendTerms.ts'))
vi.mock('@/lib/sendWords.ts', () => import('../src/lib/sendWords.ts'))
vi.mock('@/lib/sentGifts.ts', () => import('../src/lib/sentGifts.ts'))
vi.mock('@/lib/vaults.ts', () => import('../src/lib/vaults.ts'))
// The envelope scene is a 3D download that has nothing to say here.
vi.mock('@/components/gift/GiftStage.tsx', () => ({ ClaimGift: () => null }))
// The stock lists are read from the network, so the choice the page reads is held here: a chain picked, no stock yet.
vi.mock('@/components/landing/GiftChoice.tsx', () => ({
  GiftChoiceProvider: ({ children }: { children?: ReactNode }) => children,
  useGiftChoice: () => ({ feed: { state: 'ready', stocks: [] }, chain: held.chain, stock: undefined, shown: [], pickChain: () => undefined, pickStock: () => undefined }),
}))
// The keepers' health is read from the network too, so the answer the page reads is held here: none, as on the server,
// unless a test sets one. Which chains count is still worked out by the helper's own rule.
vi.mock('../src/lib/keeperHealth.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/keeperHealth.ts')>()
  return { ...real, useKeeperWorking: (chainIds: readonly number[]) => real.keeperWorkingOn(real.parseKeeperHealth(held.keepers), chainIds) }
})

const keepersWorkingOn = (...working: number[]) => ({
  kind: 'keeper_health',
  chains: [8453, 56].map((chainId) => ({ chainId, lastOkAt: working.includes(chainId) ? 1_800_000_000 : null, healthy: working.includes(chainId) })),
})

const PROMISE = 'If nobody opens the gift in that time, the shares come back to the wallet that sent them.'
const BY_HAND = 'If nobody opens the gift in that time, you can bring the shares back from Your gifts.'
const page = () => renderToStaticMarkup(createElement(SendPage))

afterEach(() => {
  held.chain = 'base'
  held.keepers = null
})

describe('the line under how long a gift waits', () => {
  it.each([
    ['base', 8453, 56],
    ['bnb', 56, 8453],
  ] as const)('on %s, promises the shares come back only while that chain keeper works', (chain, own, other) => {
    held.chain = chain
    expect(page()).toContain(BY_HAND)
    expect(page()).not.toContain(PROMISE)
    held.keepers = keepersWorkingOn(own)
    expect(page()).toContain(PROMISE)
    expect(page()).not.toContain(BY_HAND)
    held.keepers = keepersWorkingOn(other)
    expect(page()).toContain(BY_HAND)
    expect(page()).not.toContain(PROMISE)
  })

  it('says neither before a chain is picked', () => {
    held.chain = null
    held.keepers = keepersWorkingOn(8453, 56)
    expect(page()).not.toContain(PROMISE)
    expect(page()).not.toContain(BY_HAND)
  })
})
