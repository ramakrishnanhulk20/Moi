// Not covered here: the timer, the wallet and the chain. These tests prove the one rule that decides when the send
// page checks a gift by itself, and the two sentences that go with it.
import { describe, expect, it } from 'vitest'
import { AUTO_CHECK_PAUSE_MS, shouldAutoCheck } from '../src/lib/autoCheck.ts'
import { BNB_CHECKING_WORDS } from '../src/lib/bnbSendWords.ts'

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

describe('the line shown while a BNB Chain gift is being checked', () => {
  it('says what is read and that nothing is spent', () => {
    expect(BNB_CHECKING_WORDS).toBe('Moi is getting the price for this gift and checking your wallet holds enough USDT. Nothing is spent by checking.')
  })
})
