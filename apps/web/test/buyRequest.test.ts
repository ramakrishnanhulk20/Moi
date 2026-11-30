// Not covered here: Moi's live routes, the session cookie the challenge sets, or what an answer means for the gift
// (buyCheck.test.ts holds an order against the sender's choices). These tests prove that each Base purchase route is
// posted exactly the keys it takes, and that its answer is read strictly: the typed value, the server's own refusal
// code unchanged, or 'bad_reply' for an extra key, a wrong type or a status that does not fit the body.
import { DECLARATION_V1_HASH } from '@moi/base/declaration'
import { LAUNCH_STOCKS } from '@moi/base/stocks'
import { zeroAddress, type Address, type Hex } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BAD_REPLY,
  NO_REPLY,
  baseChallenge,
  basePrice,
  baseQuote,
  baseRelay,
  type QuoteAsk,
  type RelayAsk,
} from '../src/lib/buyRequest.ts'
import { currentVaultOn } from '../src/lib/vaults.ts'

const VAULT = currentVaultOn(8453)?.address as Address
const PAYER: Address = '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c'
const TOKEN = LAUNCH_STOCKS[0]?.token as Address
const KEY_ADDRESS: Address = '0x2FbE5d18a830ABF220ccf3c4E74253Ef91496B41'
const HASH: Hex = `0x${'ab'.repeat(32)}`
const SIG: Hex = `0x${'1c'.repeat(65)}`
const TERMS = { token: TOKEN, slots: 1, opensAt: 0n, expiry: 1_800_000_000n, gateToken: zeroAddress, gateMin: 0n, claimKey: KEY_ADDRESS } as const

afterEach(() => {
  vi.unstubAllGlobals()
})

// Answers every post with `body` at `status`, and keeps what was posted.
function answering(status: number, body: unknown) {
  const posted: { path: string; body: unknown }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit) => {
      posted.push({ path, body: JSON.parse(String(init.body)) })
      return new Response(JSON.stringify(body), { status })
    }),
  )
  return posted
}

const refusal = (code: string) => ({ kind: 'refused', code })

describe('buy-price', () => {
  const price = { kind: 'price', blockNumber: '40000000', stockOut: '1000', minStockOut: '990', priceImpactBps: '12', sharesPerSlotAtLeast: '990' }
  const ask = { vault: VAULT, token: TOKEN, slots: 1, amountIn: 5_000_000n }

  it('reads a good price, posted with exactly its five keys', async () => {
    const posted = answering(200, price)
    expect(await basePrice(ask)).toEqual({ kind: 'price', blockNumber: 40_000_000n, stockOut: 1000n, minStockOut: 990n, priceImpactBps: 12n, sharesPerSlotAtLeast: 990n })
    expect(posted).toEqual([{ path: '/api/base/buy-price', body: { chainId: 8453, vault: VAULT, token: TOKEN, slots: 1, amountIn: '5000000' } }])
  })

  it('refuses a price with an extra key', async () => {
    answering(200, { ...price, payer: PAYER })
    expect(await basePrice(ask)).toEqual(refusal(BAD_REPLY))
  })

  it('refuses a price with a wrong type', async () => {
    answering(200, { ...price, stockOut: 1000 })
    expect(await basePrice(ask)).toEqual(refusal(BAD_REPLY))
  })

  it('passes a server refusal through unchanged, and only with an error status', async () => {
    answering(409, refusal('price:impact_too_high'))
    expect(await basePrice(ask)).toEqual(refusal('price:impact_too_high'))
    answering(200, refusal('price:impact_too_high'))
    expect(await basePrice(ask)).toEqual(refusal(BAD_REPLY))
    answering(409, refusal('Price moved, see https://example.com'))
    expect(await basePrice(ask)).toEqual(refusal(BAD_REPLY))
  })

  it('answers no_reply when no answer came', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))))
    expect(await basePrice(ask)).toEqual(refusal(NO_REPLY))
  })
})

describe('buy-challenge', () => {
  const typedData = { domain: {}, types: {}, primaryType: 'PayerProof', message: {} }

  it('reads a good challenge, posted with exactly chainId, vault and payer', async () => {
    const posted = answering(200, { kind: 'challenge', typedData })
    expect(await baseChallenge({ vault: VAULT, payer: PAYER })).toEqual({ kind: 'challenge', typedData })
    expect(posted).toEqual([{ path: '/api/base/buy-challenge', body: { chainId: 8453, vault: VAULT, payer: PAYER } }])
  })

  it('refuses a challenge with an extra key', async () => {
    answering(200, { kind: 'challenge', typedData, session: 'abc' })
    expect(await baseChallenge({ vault: VAULT, payer: PAYER })).toEqual(refusal(BAD_REPLY))
  })

  it('refuses a challenge with a wrong type', async () => {
    answering(200, { kind: 'challenge', typedData: 'sign this' })
    expect(await baseChallenge({ vault: VAULT, payer: PAYER })).toEqual(refusal(BAD_REPLY))
  })

  it('passes a server refusal through unchanged', async () => {
    answering(403, refusal('blocked_place'))
    expect(await baseChallenge({ vault: VAULT, payer: PAYER })).toEqual(refusal('blocked_place'))
  })
})

describe('buy-quote', () => {
  const ask: QuoteAsk = { vault: VAULT, payer: PAYER, terms: TERMS, note: '0x1234', amountIn: 5_000_000n, keyProof: SIG, path: 'allowance', payerProof: { nonce: HASH, signature: SIG } }
  const common = {
    kind: 'order',
    blockNumber: '40000000',
    deadline: '1795000300',
    amountIn: '5000000',
    minStockOut: '990',
    stockOut: '1000',
    priceImpactBps: '12',
    route: HASH,
    termsHash: HASH,
    serverOk: SIG,
  }
  const allowance = {
    ...common,
    path: 'allowance',
    calls: [
      { to: VAULT, data: '0x095ea7b3', value: '0' },
      { to: VAULT, data: '0xabcdef', value: '0' },
    ],
    gas: { estimate: '600000', limit: '900000', used: '620000', approveUsed: '46000' },
  }
  const signed = {
    ...common,
    path: 'signed',
    typedData: {
      domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: VAULT },
      types: { ReceiveWithAuthorization: [{ name: 'from', type: 'address' }] },
      primaryType: 'ReceiveWithAuthorization',
      message: { from: PAYER, to: VAULT, value: '5000000', validAfter: '0', validBefore: '1795000300', nonce: HASH },
    },
    nonce: HASH,
  }

  it('reads a good order on both paths, posted with exactly the keys the route takes', async () => {
    const posted = answering(200, allowance)
    const order = await baseQuote(ask)
    expect(order).toMatchObject({ kind: 'order', path: 'allowance', deadline: 1_795_000_300n, minStockOut: 990n, gas: { limit: 900_000n, approveUsed: 46_000n } })
    expect(order.kind === 'order' && order.path === 'allowance' ? order.calls[1] : null).toEqual({ to: VAULT, data: '0xabcdef', value: 0n })
    expect(posted[0]?.path).toBe('/api/base/buy-quote')
    expect(posted[0]?.body).toEqual({
      chainId: 8453,
      vault: VAULT,
      payer: PAYER,
      terms: { token: TOKEN, slots: 1, opensAt: '0', expiry: '1800000000', gateToken: zeroAddress, gateMin: '0', claimKey: KEY_ADDRESS },
      note: '0x1234',
      amountIn: '5000000',
      declarationHash: DECLARATION_V1_HASH.toLowerCase(),
      keyProof: SIG,
      path: 'allowance',
      payerProof: { nonce: HASH, signature: SIG },
    })

    answering(200, signed)
    expect(await baseQuote({ ...ask, path: 'signed' })).toMatchObject({ path: 'signed', nonce: HASH, typedData: { message: { value: 5_000_000n, validBefore: 1_795_000_300n } } })
  })

  it('refuses an order with an extra key', async () => {
    answering(200, { ...allowance, typedData: signed.typedData })
    expect(await baseQuote(ask)).toEqual(refusal(BAD_REPLY))
    answering(200, { ...allowance, calls: [allowance.calls[0], { ...allowance.calls[1], gas: '900000' }] })
    expect(await baseQuote(ask)).toEqual(refusal(BAD_REPLY))
  })

  it('refuses an order with a wrong type', async () => {
    answering(200, { ...allowance, minStockOut: 990 })
    expect(await baseQuote(ask)).toEqual(refusal(BAD_REPLY))
    answering(200, { ...allowance, calls: [allowance.calls[0]] })
    expect(await baseQuote(ask)).toEqual(refusal(BAD_REPLY))
    answering(200, { ...signed, nonce: '0x1234' })
    expect(await baseQuote(ask)).toEqual(refusal(BAD_REPLY))
  })

  it('passes a server refusal through unchanged', async () => {
    answering(409, refusal('approval:price_off'))
    expect(await baseQuote(ask)).toEqual(refusal('approval:price_off'))
  })
})

describe('buy-relay', () => {
  const ask: RelayAsk = {
    vault: VAULT,
    terms: TERMS,
    note: '0x',
    keyProof: SIG,
    buy: { payer: PAYER, amountIn: 5_000_000n, minStockOut: 990n, deadline: 1_795_000_300n },
    payment: SIG,
    serverOk: SIG,
  }
  const relayed = { kind: 'relayed', hash: HASH, blockNumber: '40000010', giftId: '7', amountIn: '5000000' }

  it('reads a good relay answer, posted with exactly the keys the route takes', async () => {
    const posted = answering(200, relayed)
    expect(await baseRelay(ask)).toEqual({ kind: 'relayed', hash: HASH, blockNumber: 40_000_010n, giftId: 7n, amountIn: 5_000_000n })
    expect(posted[0]?.body).toEqual({
      chainId: 8453,
      vault: VAULT,
      terms: { token: TOKEN, slots: 1, opensAt: '0', expiry: '1800000000', gateToken: zeroAddress, gateMin: '0', claimKey: KEY_ADDRESS },
      note: '0x',
      keyProof: SIG,
      buy: { payer: PAYER, amountIn: '5000000', minStockOut: '990', deadline: '1795000300' },
      payment: SIG,
      serverOk: SIG,
    })
    answering(200, { kind: 'relayed_before', status: 'pending' })
    expect(await baseRelay(ask)).toEqual({ kind: 'relayed_before', status: 'pending' })
  })

  it('refuses a relay answer with an extra key', async () => {
    answering(200, { ...relayed, received: '990' })
    expect(await baseRelay(ask)).toEqual(refusal(BAD_REPLY))
  })

  it('refuses a relay answer with a wrong type', async () => {
    answering(200, { ...relayed, giftId: 7 })
    expect(await baseRelay(ask)).toEqual(refusal(BAD_REPLY))
    answering(200, { kind: 'relayed_before', status: 'lost' })
    expect(await baseRelay(ask)).toEqual(refusal(BAD_REPLY))
  })

  it('passes a server refusal through unchanged', async () => {
    answering(502, refusal('relay_failed:daily_cap'))
    expect(await baseRelay(ask)).toEqual(refusal('relay_failed:daily_cap'))
  })
})
