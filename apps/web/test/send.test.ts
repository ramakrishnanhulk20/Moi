// Not covered here: the wallet, the purchase or the vault (the Base package proves the server's side against
// live networks). These tests prove the send page's own part: how typed dollars become exact units, how a gift's
// size is checked, what the page sends, how it reads the answer, and that every refusal has plain words.
import { readFileSync } from 'node:fs'
import { DECLARATION_V1_HASH } from '@moi/base/declaration'
import { keyProofDigest, moiDomain, recoverStrict } from '@moi/base/eip712'
import { DROP_CAP_USD8, PERSONAL_GIFT_CAP_USD8, SPONSOR_GAS_FLOOR_USD8 } from '@moi/base/value'
import { zeroAddress } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { readSendAnswer, sendBody, signKeyProof, type GiftAsk } from '../src/lib/sendRequest.ts'
import { BASE_LIMITS, WAITS, checkTerms, dollarsText, usdcFromDollars } from '../src/lib/sendTerms.ts'
import { knowsSendCode, sendRefusal } from '../src/lib/sendWords.ts'

const KEY = '0x00000000000000000000000000000000000000000000000000000000000000a1'
const VAULT = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const BUYER = '0x1111111111111111111111111111111111111111'
const STOCK = '0xb200000000000000000000C2e324d24d7eEcd1fb'

describe('usdcFromDollars', () => {
  it.each([
    ['25', 25_000_000n],
    ['25.5', 25_500_000n],
    ['25.50', 25_500_000n],
    ['0.33', 330_000n],
    [' 100 ', 100_000_000n],
    ['1000', 1_000_000_000n],
    ['0', 0n],
  ])('reads %s', (typed, units) => {
    expect(usdcFromDollars(typed)).toBe(units)
  })

  it.each(['', 'abc', '-5', '+5', '1,000', '25.555', '25.', '.5', '1e3', '0x10', '025', '$25', '2 5', '99999999'])('refuses %s', (typed) => {
    expect(usdcFromDollars(typed)).toBeUndefined()
  })
})

describe('dollarsText', () => {
  it.each([
    [25_000_000n, '$25'],
    [25_500_000n, '$25.50'],
    [333_333n, '$0.33'],
    [1_000_000_000n, '$1,000'],
    [9_999n, '$0'],
  ])('writes %i as %s', (units, text) => {
    expect(dollarsText(units)).toBe(text)
  })
})

describe('checkTerms', () => {
  it('accepts a gift for one friend and says the fee is paid', () => {
    expect(checkTerms(25_000_000n, 1)).toEqual({ ok: true, total: 25_000_000n, people: 1, each: 25_000_000n, feePaid: true })
  })

  it('shares a drop out, cutting each share and never rounding it up', () => {
    expect(checkTerms(100_000_000n, 3)).toEqual({ ok: true, total: 100_000_000n, people: 3, each: 33_333_333n, feePaid: true })
  })

  it('says the fee is not paid when each person gets under 50 cents', () => {
    expect(checkTerms(100_000_000n, 500)).toMatchObject({ ok: true, each: 200_000n, feePaid: false })
    expect(checkTerms(250_000_000n, 500)).toMatchObject({ ok: true, each: 500_000n, feePaid: true })
  })

  it.each([
    [undefined, 1, 'no_amount'],
    [999_999n, 1, 'too_little'],
    [100_000_001n, 1, 'over_friend_limit'],
    [1_000_000_001n, 2, 'over_drop_limit'],
    [25_000_000n, 0, 'bad_people'],
    [25_000_000n, 501, 'bad_people'],
    [25_000_000n, 2.5, 'bad_people'],
  ])('refuses %s shared by %s', (total, people, problem) => {
    expect(checkTerms(total as bigint | undefined, people)).toEqual({ ok: false, problem })
  })

  it('allows a gift at each limit exactly', () => {
    expect(checkTerms(1_000_000n, 1).ok).toBe(true)
    expect(checkTerms(100_000_000n, 1).ok).toBe(true)
    expect(checkTerms(1_000_000_000n, 500).ok).toBe(true)
  })

  it('states the same limits the Base code enforces', () => {
    // The code counts dollars with 8 decimals and USDC has 6.
    expect(BASE_LIMITS.friendMost * 100n).toBe(PERSONAL_GIFT_CAP_USD8)
    expect(BASE_LIMITS.dropMost * 100n).toBe(DROP_CAP_USD8)
    expect(BASE_LIMITS.feePaidFrom * 100n).toBe(SPONSOR_GAS_FLOOR_USD8)
    expect(readFileSync(new URL('../../../chains/base/core/src/value.ts', import.meta.url), 'utf8')).toContain(`const MAX_SLOTS = ${BASE_LIMITS.mostPeople}\n`)
  })

  it('offers waits inside the vault\'s one hour to 90 days', () => {
    for (const wait of WAITS) expect(wait.seconds >= 3_600 && wait.seconds <= 90 * 86_400).toBe(true)
  })
})

describe('what the page sends', () => {
  const ask: GiftAsk = { chainId: 8453, stock: STOCK, usdcIn: 25_000_000n, buyer: BUYER, people: 1, claimKey: KEY, vault: VAULT, expiry: 1_800_000_000n, note: '0x' }

  it('signs the key proof the vault checks, for this buyer', async () => {
    const signature = await signKeyProof(KEY, 8453, VAULT, BUYER)
    expect(await recoverStrict(keyProofDigest(moiDomain(8453, VAULT), BUYER), signature)).toBe(privateKeyToAddress(KEY))
    const other = keyProofDigest(moiDomain(8453, VAULT), '0x2222222222222222222222222222222222222222')
    expect(await recoverStrict(other, signature)).not.toBe(privateKeyToAddress(KEY))
  })

  it('builds the body the server reads: amounts as digits, the key as an address, no gate, the declaration hash', async () => {
    const body = await sendBody(ask)
    expect(body).toMatchObject({
      chainId: 8453,
      stock: STOCK,
      usdcIn: '25000000',
      buyer: BUYER,
      slots: 1,
      claimKey: privateKeyToAddress(KEY),
      opensAt: '0',
      expiry: '1800000000',
      gateToken: zeroAddress,
      gateMin: '0',
      sealedNote: '0x',
      declarationHash: DECLARATION_V1_HASH,
    })
    expect(Object.keys(body).sort()).toEqual(
      ['buyer', 'chainId', 'claimKey', 'declarationHash', 'expiry', 'gateMin', 'gateToken', 'keyProof', 'opensAt', 'sealedNote', 'slots', 'stock', 'usdcIn'].sort(),
    )
    expect(JSON.stringify(body)).not.toContain(KEY.slice(2))
  })
})

describe('readSendAnswer', () => {
  const call = { to: STOCK, data: '0xabcdef', gas: '90000' }
  const bundle = { kind: 'bundle', blockNumber: '1', deadline: '2', amountOut: '7185800', minOut: '6826510', amountPerSlot: '7185800', slots: 1, total: '7185800', valueUsd8: {}, calls: [call, call, call, call] }

  it('reads a whole bundle', () => {
    const read = readSendAnswer(bundle)
    expect(read.kind).toBe('bundle')
    if (read.kind !== 'bundle') return
    expect(read.bundle).toMatchObject({ deadline: 2n, amountOut: 7_185_800n, minOut: 6_826_510n, amountPerSlot: 7_185_800n, slots: 1, total: 7_185_800n })
    expect(read.bundle.calls).toHaveLength(4)
    expect(read.bundle.calls[0]).toEqual({ to: STOCK, data: '0xabcdef', gas: 90_000n })
  })

  it('reads a refusal in either word the server uses', () => {
    expect(readSendAnswer({ kind: 'refused', code: 'vault_not_deployed' })).toEqual({ kind: 'refused', code: 'vault_not_deployed' })
    expect(readSendAnswer({ kind: 'refuse', code: 'quote_refused:impact_too_high' })).toEqual({ kind: 'refused', code: 'quote_refused:impact_too_high' })
  })

  it.each([
    ['nothing', null],
    ['three calls', { ...bundle, calls: [call, call, call] }],
    ['five calls', { ...bundle, calls: [call, call, call, call, call] }],
    ['a call with no gas', { ...bundle, calls: [call, call, call, { to: STOCK, data: '0x' }] }],
    ['a call to something that is not an address', { ...bundle, calls: [call, call, call, { ...call, to: 'vault' }] }],
    ['an amount that is not digits', { ...bundle, amountOut: '7.1858' }],
    ['a negative amount', { ...bundle, minOut: '-1' }],
    ['no time limit for the purchase', { ...bundle, deadline: undefined }],
    ['slots of zero', { ...bundle, slots: 0 }],
    ['a refusal whose code is a sentence', { kind: 'refused', code: 'Insufficient liquidity' }],
  ])('answers unreachable for %s', (_, reply) => {
    expect(readSendAnswer(reply)).toEqual({ kind: 'unreachable' })
  })
})

describe('refusal words', () => {
  const architecture = readFileSync(new URL('../../../chains/base/ARCHITECTURE.md', import.meta.url), 'utf8')
  const row = (start: string) => {
    const line = architecture.split('\n').find((entry) => entry.startsWith(start))
    if (line === undefined) throw new Error(`The architecture note has no row starting ${start}`)
    return [...line.slice(start.length).matchAll(/`([a-z_:<> ]+)`/g)].map((match) => match[1] ?? '')
  }

  it('has its own words for every code the send route can answer', () => {
    const quote = row('| quote code |')
    const codes = row('| `prepareGift` |').flatMap((code) => (code === 'quote_refused:<quote code>' ? quote.map((sub) => `quote_refused:${sub}`) : [code]))
    expect(codes.length).toBeGreaterThan(24)
    expect(codes.filter((code) => !knowsSendCode(code))).toEqual([])
  })

  it('falls back to a plain try-again for a code it was never taught', () => {
    expect(knowsSendCode('brand_new_code')).toBe(false)
    expect(sendRefusal('quote_refused:brand_new').again).toBe(true)
  })
})
