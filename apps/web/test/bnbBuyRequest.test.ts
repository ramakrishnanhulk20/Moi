// Not covered here: Moi's live routes, a browser's cookies, or whether an order is right for the gift (bnbBuyCheck
// does that). These tests prove what the page posts to each BNB Chain purchase route, field for field, and how it
// reads each answer: the one good shape, an extra key or a field of the wrong kind refused as 'bad_reply', and a
// server refusal passed through with its own code.
import { BNB_DECLARATION_V1_HASH, declarationHash, BNB_DECLARATION_V1 } from '@moi/bnb/escrow/region'
import type { GiftTerms } from '@moi/escrow/typedData'
import type { Address, Hex } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bnbChallenge, bnbPrice, bnbQuote, bnbRelay, type BnbQuoteAsk, type BnbRelayAsk } from '../src/lib/bnbBuyRequest.ts'

const VAULT: Address = '0x550B6Daa1559D044440dCb64403047698B7fDB37'
const PAYER: Address = '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c'
const NVDAB: Address = '0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436'
const KEY_ADDRESS: Address = '0x2FbE5d18a830ABF220ccf3c4E74253Ef91496B41'
const ZERO: Address = '0x0000000000000000000000000000000000000000'
const E18 = 10n ** 18n
const HASH: Hex = `0x${'ab'.repeat(32)}`
const SIG65: Hex = `0x${'11'.repeat(64)}1b`

const TERMS: GiftTerms = { token: NVDAB, slots: 1, opensAt: 0n, expiry: 1_800_000_000n, gateToken: ZERO, gateMin: 0n, claimKey: KEY_ADDRESS }

type Posted = { path: string; body: unknown }

function serve(status: number, body: unknown): Posted[] {
  const posted: Posted[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit) => {
      posted.push({ path, body: JSON.parse(String(init.body)) })
      return new Response(JSON.stringify(body), { status })
    }),
  )
  return posted
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('bnbPrice', () => {
  const good = { kind: 'price', block: '136565146', stockOut: '6610307176409894', minStockOut: '6544204104645796', sharesPerSlotAtLeast: '3272102052322898' }

  it('posts the five fields and reads a good price', async () => {
    const posted = serve(200, good)
    const price = await bnbPrice({ vault: VAULT, token: NVDAB, slots: 2, amountIn: E18 })
    expect(posted).toEqual([{ path: '/api/bnb/buy-price', body: { chainId: 56, vault: VAULT, token: NVDAB, slots: 2, amountIn: E18.toString() } }])
    expect(price).toEqual({ kind: 'price', block: 136_565_146n, stockOut: 6_610_307_176_409_894n, minStockOut: 6_544_204_104_645_796n, sharesPerSlotAtLeast: 3_272_102_052_322_898n })
  })

  it('refuses an extra key', async () => {
    serve(200, { ...good, route: '0xad43f73d' })
    expect(await bnbPrice({ vault: VAULT, token: NVDAB, slots: 2, amountIn: E18 })).toEqual({ kind: 'refused', code: 'bad_reply' })
  })

  it('refuses a wrong type, and a price that does not add up', async () => {
    serve(200, { ...good, stockOut: 6_610_307_176_409_894 })
    expect(await bnbPrice({ vault: VAULT, token: NVDAB, slots: 2, amountIn: E18 })).toEqual({ kind: 'refused', code: 'bad_reply' })
    serve(200, { ...good, sharesPerSlotAtLeast: '6544204104645796' })
    expect(await bnbPrice({ vault: VAULT, token: NVDAB, slots: 2, amountIn: E18 })).toEqual({ kind: 'refused', code: 'bad_reply' })
    serve(200, { ...good, minStockOut: '6610307176409895', sharesPerSlotAtLeast: '3305153588204947' })
    expect(await bnbPrice({ vault: VAULT, token: NVDAB, slots: 2, amountIn: E18 })).toEqual({ kind: 'refused', code: 'bad_reply' })
  })

  it('passes a server refusal through, and nothing that is not a code', async () => {
    serve(409, { kind: 'refused', code: 'price:bad_token' })
    expect(await bnbPrice({ vault: VAULT, token: NVDAB, slots: 1, amountIn: E18 })).toEqual({ kind: 'refused', code: 'price:bad_token' })
    serve(502, { kind: 'refused', code: 'Upstream said <b>no</b>' })
    expect(await bnbPrice({ vault: VAULT, token: NVDAB, slots: 1, amountIn: E18 })).toEqual({ kind: 'refused', code: 'bad_reply' })
    serve(200, { kind: 'refused', code: 'price:bad_token' })
    expect(await bnbPrice({ vault: VAULT, token: NVDAB, slots: 1, amountIn: E18 })).toEqual({ kind: 'refused', code: 'bad_reply' })
  })
})

describe('bnbChallenge', () => {
  const typedData = { domain: { name: 'Moi' }, message: { payer: PAYER } }

  it('posts chain, vault and payer, and reads the challenge', async () => {
    const posted = serve(200, { kind: 'challenge', typedData })
    expect(await bnbChallenge({ vault: VAULT, payer: PAYER })).toEqual({ kind: 'challenge', typedData })
    expect(posted).toEqual([{ path: '/api/bnb/buy-challenge', body: { chainId: 56, vault: VAULT, payer: PAYER } }])
  })

  it('refuses an extra key', async () => {
    serve(200, { kind: 'challenge', typedData, session: 'abc' })
    expect(await bnbChallenge({ vault: VAULT, payer: PAYER })).toEqual({ kind: 'refused', code: 'bad_reply' })
  })

  it('refuses a wrong type', async () => {
    serve(200, { kind: 'order', typedData })
    expect(await bnbChallenge({ vault: VAULT, payer: PAYER })).toEqual({ kind: 'refused', code: 'bad_reply' })
  })

  it('passes a server refusal through', async () => {
    serve(403, { kind: 'refused', code: 'blocked_place' })
    expect(await bnbChallenge({ vault: VAULT, payer: PAYER })).toEqual({ kind: 'refused', code: 'blocked_place' })
  })
})

describe('bnbQuote', () => {
  const quoteAsk = (path: 'allowance' | 'permit2'): BnbQuoteAsk => ({
    vault: VAULT,
    payer: PAYER,
    terms: TERMS,
    note: '0x01ab',
    amountIn: E18,
    keyProof: SIG65,
    path,
    payerProof: { nonce: HASH, signature: SIG65 },
  })
  const fields = {
    kind: 'order',
    block: '136565146',
    deadline: '1796019868',
    amountIn: E18.toString(),
    minStockOut: '6544204104645796',
    stockOut: '6610307176409894',
    routeHash: HASH,
    termsHash: HASH,
    serverOk: SIG65,
  }
  const allowance = {
    ...fields,
    path: 'allowance',
    calls: [
      { to: '0x55d398326f99059fF775485246999027B3197955', data: '0x095ea7b3', value: '0' },
      { to: VAULT, data: '0xabcdef01', value: '0' },
    ],
    gas: { estimate: '800000', limit: '1040000', used: '700000', approveUsed: '46000' },
  }
  const permit2 = { ...fields, path: 'permit2', typedData: { primaryType: 'PermitWitnessTransferFrom' }, nonce: '77', permit2Allowance: { needed: E18.toString(), current: '0' } }

  it('posts exactly the keys the server parses, and reads each path', async () => {
    const posted = serve(200, allowance)
    const order = await bnbQuote(quoteAsk('allowance'))
    expect(posted[0]).toEqual({
      path: '/api/bnb/buy-quote',
      body: {
        chainId: 56,
        vault: VAULT,
        payer: PAYER,
        terms: { token: NVDAB, slots: 1, opensAt: '0', expiry: '1800000000', gateToken: ZERO, gateMin: '0', claimKey: KEY_ADDRESS },
        note: '0x01ab',
        amountIn: E18.toString(),
        declarationHash: BNB_DECLARATION_V1_HASH.toLowerCase(),
        keyProof: SIG65,
        path: 'allowance',
        payerProof: { nonce: HASH, signature: SIG65 },
      },
    })
    expect(order).toMatchObject({ path: 'allowance', deadline: 1_796_019_868n, calls: [{ value: 0n }, { to: VAULT, data: '0xabcdef01', value: 0n }], gas: { limit: 1_040_000n } })
    serve(200, permit2)
    expect(await bnbQuote(quoteAsk('permit2'))).toMatchObject({ path: 'permit2', nonce: 77n, permit2Allowance: { needed: E18, current: 0n } })
  })

  it('names the declaration hash of the words a BNB Chain sender sees', () => {
    expect(declarationHash(BNB_DECLARATION_V1)).toBe(BNB_DECLARATION_V1_HASH)
  })

  it('refuses an extra key, and an order on another path', async () => {
    serve(200, { ...allowance, routerCallData: '0xad43f73d' })
    expect(await bnbQuote(quoteAsk('allowance'))).toEqual({ kind: 'refused', code: 'bad_reply' })
    serve(200, permit2)
    expect(await bnbQuote(quoteAsk('allowance'))).toEqual({ kind: 'refused', code: 'bad_reply' })
  })

  it('refuses a wrong type', async () => {
    for (const bad of [
      { ...allowance, deadline: 1_796_019_868 },
      { ...allowance, serverOk: SIG65.slice(0, -2) },
      { ...allowance, calls: [allowance.calls[0], { to: VAULT, data: '0xabcdef01', value: '1' }] },
      { ...allowance, calls: [allowance.calls[0]] },
      { ...permit2, nonce: '0x4d' },
    ]) {
      serve(200, bad)
      expect(await bnbQuote(quoteAsk(bad.path as 'allowance' | 'permit2'))).toEqual({ kind: 'refused', code: 'bad_reply' })
    }
  })

  it('passes a server refusal through', async () => {
    serve(409, { kind: 'refused', code: 'approval:price_off' })
    expect(await bnbQuote(quoteAsk('permit2'))).toEqual({ kind: 'refused', code: 'approval:price_off' })
  })
})

describe('bnbRelay', () => {
  const relayAsk: BnbRelayAsk = {
    vault: VAULT,
    terms: TERMS,
    note: '0x',
    keyProof: SIG65,
    buy: { payer: PAYER, amountIn: E18, minStockOut: 6_544_204_104_645_796n, deadline: 1_796_019_868n },
    routeHash: HASH,
    permitNonce: 77n,
    permitSignature: SIG65,
    serverOk: SIG65,
  }
  const sent = { kind: 'sent', hash: HASH, blockNumber: '136565160', bought: { giftId: '7', amountIn: E18.toString(), received: '6600000000000000' }, reused: false }

  it('posts the route by its hash only, and reads a sent purchase', async () => {
    const posted = serve(200, sent)
    expect(await bnbRelay(relayAsk)).toEqual({ kind: 'sent', hash: HASH, blockNumber: 136_565_160n, bought: { giftId: 7n, amountIn: E18, received: 6_600_000_000_000_000n }, reused: false })
    expect(posted[0]?.path).toBe('/api/bnb/buy-relay')
    expect(Object.keys(posted[0]?.body as object).sort()).toEqual(['buy', 'chainId', 'keyProof', 'note', 'permitNonce', 'permitSignature', 'routeHash', 'serverOk', 'terms', 'vault'])
    expect(posted[0]?.body).toMatchObject({ chainId: 56, buy: { amountIn: E18.toString(), deadline: '1796019868' }, permitNonce: '77' })
  })

  it('refuses an extra key', async () => {
    serve(200, { ...sent, bought: { ...sent.bought, remainder: '0' } })
    expect(await bnbRelay(relayAsk)).toEqual({ kind: 'refused', code: 'bad_reply' })
  })

  it('refuses a wrong type', async () => {
    serve(200, { ...sent, reused: 'false' })
    expect(await bnbRelay(relayAsk)).toEqual({ kind: 'refused', code: 'bad_reply' })
  })

  it('passes a server refusal through, and calls no answer unreachable', async () => {
    serve(502, { kind: 'refused', code: 'relay_failed:timeout' })
    expect(await bnbRelay(relayAsk)).toEqual({ kind: 'refused', code: 'relay_failed:timeout' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    expect(await bnbRelay(relayAsk)).toEqual({ kind: 'unreachable' })
  })
})
