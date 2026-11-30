// Not covered here: the timer, the wallet and the chain. These tests prove the one rule that decides when the send
// page asks for a price or reads a wallet by itself, how that rule serves a price that needs no wallet, and the
// two sentences shown while that happens.
import { describe, expect, it } from 'vitest'
import { AUTO_CHECK_PAUSE_MS, shouldAutoCheck } from '../src/lib/autoCheck.ts'
import { BNB_CHECKING_WORDS } from '../src/lib/bnbSendWords.ts'
import { BASE_CHECKING_WORDS } from '../src/lib/sendWords.ts'

const READY = { canCheck: true, walletReady: true, busy: false, key: 'form-a|0x1', checkedKey: null, triedKey: null } as const

describe('when the page checks a gift by itself', () => {
  it('checks when the form is right, a wallet is connected, nothing is running and this form was never checked', () => {
    expect(shouldAutoCheck(READY)).toBe(true)
  })

  it('does not check while the form is not right yet', () => {
    expect(shouldAutoCheck({ ...READY, canCheck: false })).toBe(false)
  })

  it('does not check without a ready wallet', () => {
    expect(shouldAutoCheck({ ...READY, walletReady: false })).toBe(false)
  })

  it('does not start a second check while one is running or a gift is being made', () => {
    expect(shouldAutoCheck({ ...READY, busy: true })).toBe(false)
  })

  it('does not check a form that is already checked', () => {
    expect(shouldAutoCheck({ ...READY, checkedKey: 'form-a|0x1' })).toBe(false)
  })

  it('does not ask again about a form whose last check was refused', () => {
    expect(shouldAutoCheck({ ...READY, triedKey: 'form-a|0x1' })).toBe(false)
  })

  it('checks again once the form or the wallet changes, whatever was checked or refused before', () => {
    expect(shouldAutoCheck({ ...READY, key: 'form-b|0x1', checkedKey: 'form-a|0x1' })).toBe(true)
    expect(shouldAutoCheck({ ...READY, key: 'form-a|0x2', triedKey: 'form-a|0x1' })).toBe(true)
  })

  it('waits for the sender to stop typing, but not so long that the page feels stuck', () => {
    expect(AUTO_CHECK_PAUSE_MS).toBe(700)
  })
})

describe('the price, which needs no wallet', () => {
  // The price is asked with walletReady always true and a key of the stock, the amount and the head count only.
  const PRICE = { canCheck: true, walletReady: true, busy: false, key: 'Base:NVDA|25|1', checkedKey: null, triedKey: null } as const

  it('is asked as soon as the form is right, with nothing connected', () => {
    expect(shouldAutoCheck(PRICE)).toBe(true)
  })

  it('is asked again for a new stock, amount or head count, and for none of a note, a wait or the tick', () => {
    const answered = { ...PRICE, checkedKey: PRICE.key }
    expect(shouldAutoCheck(answered)).toBe(false)
    for (const key of ['Base:AAPL|25|1', 'Base:NVDA|30|1', 'Base:NVDA|25|10']) expect(shouldAutoCheck({ ...answered, key })).toBe(true)
  })

  it('keeps a price refusal on the page until the sender asks again, and does not ask on its own', () => {
    expect(shouldAutoCheck({ ...PRICE, checkedKey: PRICE.key })).toBe(false)
    expect(shouldAutoCheck({ ...PRICE, checkedKey: null })).toBe(true)
  })

  it('does not ask while a gift is being made', () => {
    expect(shouldAutoCheck({ ...PRICE, busy: true })).toBe(false)
  })
})

describe('the line shown while a gift is priced and the wallet is read', () => {
  it('says what is read and that nothing is spent, in USDC on Base', () => {
    expect(BASE_CHECKING_WORDS).toBe('Moi is getting the price for this gift and checking your wallet holds enough USDC. Nothing is spent by checking.')
  })

  it('says the same in USDT on BNB Chain', () => {
    expect(BNB_CHECKING_WORDS).toBe('Moi is getting the price for this gift and checking your wallet holds enough USDT. Nothing is spent by checking.')
  })
})
