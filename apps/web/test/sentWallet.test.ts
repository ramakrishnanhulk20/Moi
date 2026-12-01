// Not covered here: a real wallet, a real node, how the wallet part looks, or what React does between renders. There
// is no browser in this suite, so the wallet part is drawn with its hooks held by this file and tapped through its own
// buttons, with a stand-in reader and a stand-in wallet. These tests prove the check it runs before any wallet opens:
// a call the vault would undo stops with the vault's own words, and a call that would go through, or a read that fails
// or hangs past six seconds, lets the wallet open, so Moi's reader being down never blocks a sender's own way back.
// They also prove the check runs before the Yes tap, so that tap asks the wallet at once with no read in between.
import { giftVaultAbi as firstBaseAbi } from '@moi/base/abi/giftVault'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { giftVaultAbi as firstBnbAbi } from '@moi/bnb/generated/giftVaultAbi'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { BaseError, encodeErrorResult, getAddress, type Abi, type Address, type Hex } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SentWallet } from '../src/components/sent/SentWallet.tsx'
import { backRevertDataWords } from '../src/lib/sentWords.ts'
import { bnbRefundCall, checkBeforeWallet, closeCall, dryRunOn, refundCall, takeBackCall, type WalletCall } from '../src/lib/takeBack.ts'
import { currentVaultOn, firstVaultOn, type VaultRecord } from '../src/lib/vaults.ts'

// The wallet part is drawn with its hooks held here: each hook call takes the next cell, and an effect runs after the
// drawing that asked for it, and again only when one of its inputs changed. Outside a drawing every hook is React's own.
const held = vi.hoisted(() => ({ cells: null as { value: unknown }[] | null, at: 0, due: [] as (() => void)[] }))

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
  const useEffect = (run: () => void | (() => void), inputs?: readonly unknown[]) => {
    if (held.cells === null) return real.useEffect(run, inputs)
    const one = cell(() => ({}))
    const was = one.value as { inputs?: readonly unknown[]; stop?: () => void }
    const same = was.inputs !== undefined && inputs !== undefined && inputs.length === was.inputs.length && inputs.every((input, index) => Object.is(input, was.inputs?.[index]))
    if (same) return
    held.due.push(() => {
      was.stop?.()
      const stop = run()
      one.value = { inputs, stop: typeof stop === 'function' ? stop : undefined }
    })
  }
  return { ...real, useState, useEffect }
})

// The wallet the part sees, Moi's reader it checks with, and the chain of every wallet asked to open, in order.
const stand = vi.hoisted(() => ({
  wallet: null as unknown,
  reader: undefined as unknown,
  walletSays: 'nothing' as 'nothing' | 'no',
  opened: [] as number[],
}))

const askWallet = vi.hoisted(() => (chainId: number) => {
  stand.opened.push(chainId)
  // A wallet that never answers leaves the part waiting on it; one that says no throws as a wallet does.
  return stand.walletSays === 'no' ? Promise.reject(Object.assign(new Error('User rejected the request.'), { code: 4001 })) : new Promise<never>(() => undefined)
})

vi.mock('@privy-io/react-auth', () => ({ usePrivy: () => ({ ready: true }) }))
vi.mock('@/components/wallet/OwnWallet.tsx', () => ({ OwnWallet: ({ children }: { children: unknown }) => children }))
vi.mock('@/components/wallet/usePayingWallet.ts', () => ({ usePayingWallet: () => ({ wallet: stand.wallet, ready: true, connect: () => undefined }) }))
vi.mock('@/lib/bnbChain.ts', () => ({ BNB_CHAIN_ID: 56, bnbReader: () => stand.reader }))
vi.mock('@/lib/bnbSentRead.ts', () => ({ bnbRevertName: async () => undefined, waitBnbMined: async () => ({ status: 'unknown' }) }))
vi.mock('@/lib/bnbSigner.ts', () => ({ bnbSigner: () => askWallet(56) }))
vi.mock('@/lib/giftRead.ts', () => ({ readerFor: () => stand.reader }))
vi.mock('@/lib/sendChain.ts', () => ({ revertName: async () => undefined, waitMined: async () => ({ status: 'unknown' }) }))
vi.mock('@/lib/sentWords.ts', () => import('../src/lib/sentWords.ts'))
vi.mock('@/lib/takeBack.ts', () => import('../src/lib/takeBack.ts'))
vi.mock('@/lib/vaults.ts', () => import('../src/lib/vaults.ts'))
vi.mock('@/lib/walletFault.ts', () => import('../src/lib/walletFault.ts'))
vi.mock('@/lib/walletPort.ts', () => ({ openWallet: (_wallet: unknown, chainId: number) => askWallet(chainId) }))

function addressOf(vault: VaultRecord | null): Address {
  if (vault === null) throw new Error('The vault list is missing a vault these tests read.')
  return vault.address
}

const BASE_V3 = addressOf(currentVaultOn(8453))
const BNB_V3 = addressOf(currentVaultOn(56))
const BASE_FIRST = addressOf(firstVaultOn(8453))
const BNB_FIRST = addressOf(firstVaultOn(56))
const SENDER = getAddress('0x96e854abddc5c618ca843956d1303017b586ab75')
const NOT_OPEN = 'This gift is no longer open, so there is nothing left to take back.'
const FALLBACK = 'The chain turned that down. Nothing changed.'

/** A reader whose eth_call is undone by the vault with `data`, as viem reports it. */
const undoing = (data: unknown) => ({
  call: vi.fn(async (_request: unknown) => {
    throw new BaseError('The call was undone.', { cause: { data } as never })
  }),
})

const passing = () => ({ call: vi.fn(async (_request: unknown) => ({ data: '0x' as Hex })) })

const wordsFor = (chainId: number, v3: boolean) => (revertData: Hex) => backRevertDataWords(chainId, v3, revertData)

describe('the check before the wallet opens', () => {
  it.each<[string, number, boolean, Abi, WalletCall]>([
    ["Base's version 3 vault", 8453, true, b20GiftVaultAbi, takeBackCall(8453, BASE_V3, 41n)],
    ["BNB Chain's version 3 vault", 56, true, bStockGiftVaultAbi, closeCall(56, BNB_V3, 41n)],
    ["Base's first vault", 8453, false, firstBaseAbi, refundCall(BASE_FIRST, 41n)],
    ["BNB Chain's first vault", 56, false, firstBnbAbi, bnbRefundCall(BNB_FIRST, 41n)],
  ])('stops on GiftNotOpen from %s with its words, and never opens the wallet', async (_, chainId, v3, abi, call) => {
    const reader = undoing(encodeErrorResult({ abi, errorName: 'GiftNotOpen' }))
    expect(await checkBeforeWallet(dryRunOn(reader), call, SENDER, wordsFor(chainId, v3))).toEqual({ go: false, words: NOT_OPEN })
    expect(reader.call).toHaveBeenCalledTimes(1)
    expect(reader.call).toHaveBeenCalledWith({ account: SENDER, to: call.to, data: call.data })
  })

  it('stops with the plain words when the vault undoes the call with an error it does not name', async () => {
    const call = takeBackCall(8453, BASE_V3, 41n)
    for (const data of ['0xdeadbeef', '0x', encodeErrorResult({ abi: bStockGiftVaultAbi, errorName: 'StockShort' })]) {
      expect(await checkBeforeWallet(dryRunOn(undoing(data)), call, SENDER, wordsFor(8453, true))).toEqual({ go: false, words: FALLBACK })
    }
  })

  it('opens the wallet when the call would go through', async () => {
    const reader = passing()
    const call = takeBackCall(56, BNB_V3, 41n)
    expect(await checkBeforeWallet(dryRunOn(reader), call, SENDER, wordsFor(56, true))).toEqual({ go: true })
    expect(reader.call).toHaveBeenCalledWith({ account: SENDER, to: BNB_V3, data: call.data })
  })

  it('opens the wallet when the read itself fails, and never throws', async () => {
    const call = takeBackCall(8453, BASE_V3, 41n)
    const words = wordsFor(8453, true)
    const offline = { call: async () => Promise.reject(new TypeError('fetch failed')) }
    const noData = { call: async () => Promise.reject(new BaseError('HTTP request failed.')) }
    const oddData = undoing({ not: 'hex' })
    for (const reader of [offline, noData, oddData]) {
      expect(await checkBeforeWallet(dryRunOn(reader), call, SENDER, words)).toEqual({ go: true })
    }
    expect(await checkBeforeWallet(dryRunOn(undefined), call, SENDER, words)).toEqual({ go: true })
    const broken = async () => Promise.reject(new Error('the read broke'))
    expect(await checkBeforeWallet(broken, call, SENDER, words)).toEqual({ go: true })
  })
})

type WalletProps = Parameters<typeof SentWallet>[0]
type Shown = ReactElement<{ children?: ReactNode; onClick?: () => void; disabled?: boolean }>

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

const YES = 'Yes, take it back'

/** The wallet part for `patch`, drawn with its hooks held here. `settle` lets every answer already on its way arrive, then draws again. */
function walletPart(patch: Partial<WalletProps> = {}) {
  const props: WalletProps = {
    chainId: 8453,
    chain: 'Base',
    call: takeBackCall(8453, BASE_V3, 41n),
    must: SENDER,
    coin: 'ETH',
    yes: YES,
    onDone: () => undefined,
    onCancel: () => undefined,
    revertNamer: async () => undefined,
    ...patch,
  }
  const outer = SentWallet(props) as ReactElement<{ children: ReactElement<WalletProps> }>
  const part = outer.props.children
  const Sender = part.type as (props: WalletProps) => ReactNode
  const cells: { value: unknown }[] = []
  let tree: ReactNode = null
  const draw = () => {
    held.cells = cells
    held.at = 0
    try {
      tree = Sender(part.props)
    } finally {
      held.cells = null
    }
    for (const run of held.due.splice(0)) run()
  }
  draw()
  const buttons = () => shownIn(tree).filter((one) => one.type === 'button')
  const yes = () => buttons().find((one) => textOf(one) === YES)
  return {
    draw,
    settle: async () => {
      await new Promise((done) => setTimeout(done, 0))
      draw()
    },
    yes,
    buttons: () => buttons().map(textOf),
    text: () => textOf(tree),
    /** Taps Yes and returns at once, without letting anything the tap started run on. */
    tapYes: () => {
      const button = yes()
      if (button?.props.onClick === undefined || button.props.disabled === true) throw new Error('The part shows no Yes button to tap.')
      button.props.onClick()
    },
  }
}

describe('the wallet part', () => {
  beforeEach(() => {
    stand.wallet = { address: SENDER, chainId: 'eip155:8453' }
    stand.walletSays = 'nothing'
    stand.opened = []
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('runs the check once, as soon as the wallet that may send is connected, before any tap', async () => {
    const reader = passing()
    stand.reader = reader
    const part = walletPart()
    expect(reader.call).toHaveBeenCalledTimes(1)
    expect(reader.call).toHaveBeenCalledWith({ account: SENDER, to: BASE_V3, data: takeBackCall(8453, BASE_V3, 41n).data })
    expect(part.yes()?.props.disabled).toBe(true)
    await part.settle()
    part.draw()
    expect(part.yes()?.props.disabled).toBe(false)
    expect(reader.call).toHaveBeenCalledTimes(1)
    expect(stand.opened).toEqual([])
  })

  it('runs no check while the wallet connected is not the one the vault takes the call from', () => {
    stand.wallet = { address: getAddress('0x1111111111111111111111111111111111111111'), chainId: 'eip155:8453' }
    const reader = passing()
    stand.reader = reader
    walletPart()
    expect(reader.call).not.toHaveBeenCalled()
  })

  it.each([
    [8453, takeBackCall(8453, BASE_V3, 41n)],
    [56, closeCall(56, BNB_V3, 41n)],
  ] as const)('asks the wallet on the Yes tap itself, with no read awaited before it, on chain %i', async (chainId, call) => {
    const reader = passing()
    stand.reader = reader
    const part = walletPart({ chainId, call })
    await part.settle()
    part.tapYes()
    expect(stand.opened).toEqual([chainId])
    expect(reader.call).toHaveBeenCalledTimes(1)
  })

  it('lets the wallet open once a read that never answers has had six seconds', async () => {
    vi.useFakeTimers()
    stand.reader = { call: vi.fn(() => new Promise(() => undefined)) }
    const part = walletPart()
    await vi.advanceTimersByTimeAsync(5_999)
    part.draw()
    expect(part.yes()?.props.disabled).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    part.draw()
    expect(part.yes()?.props.disabled).toBe(false)
    part.tapYes()
    expect(stand.opened).toEqual([8453])
  })

  it('shows the vault words where the Yes button was when the check finds the gift no longer open', async () => {
    stand.reader = undoing(encodeErrorResult({ abi: b20GiftVaultAbi, errorName: 'GiftNotOpen' }))
    const part = walletPart()
    await part.settle()
    expect(part.yes()).toBeUndefined()
    expect(part.buttons()).toEqual(['Leave it'])
    expect(part.text()).toContain(NOT_OPEN)
    expect(stand.opened).toEqual([])
  })

  it('checks again before the next tap once the wallet says no', async () => {
    stand.walletSays = 'no'
    const reader = passing()
    stand.reader = reader
    const part = walletPart()
    await part.settle()
    part.tapYes()
    await part.settle()
    expect(part.text()).toContain('said no')
    expect(reader.call).toHaveBeenCalledTimes(2)
    expect(part.yes()?.props.disabled).toBe(true)
    await part.settle()
    expect(part.yes()?.props.disabled).toBe(false)
  })
})
