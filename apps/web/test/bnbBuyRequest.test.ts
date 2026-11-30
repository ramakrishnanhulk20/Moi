// Not covered here: Moi's live routes, a browser's cookies, whether an order is right for the gift
// (@moi/bnb/escrow/orderCheck does that), or each way an answer is refused once it arrives (the BNB package's
// escrowBuyOrder tests prove the readers). These tests prove what the page posts to each BNB Chain purchase route,
// field for field, that a good answer comes back read, and that no answer at all is 'unreachable'.
import type { BnbQuoteAsk, BnbRelayAsk } from '@moi/bnb/escrow/buyOrder'
import { BNB_DECLARATION_V1_HASH, declarationHash, BNB_DECLARATION_V1 } from '@moi/bnb/escrow/region'
import type { GiftTerms } from '@moi/escrow/typedData'
import type { Address, Hex } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bnbChallenge, bnbPrice, bnbQuote, bnbRelay } from '../src/lib/bnbBuyRequest.ts'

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
})

describe('bnbChallenge', () => {
  const typedData = { domain: { name: 'Moi' }, message: { payer: PAYER } }

  it('posts chain, vault and payer, and reads the challenge', async () => {
    const posted = serve(200, { kind: 'challenge', typedData })
    expect(await bnbChallenge({ vault: VAULT, payer: PAYER })).toEqual({ kind: 'challenge', typedData })
    expect(posted).toEqual([{ path: '/api/bnb/buy-challenge', body: { chainId: 56, vault: VAULT, payer: PAYER } }])
  })
})

describe('bnbQuote', () => {
  const quoteAsk = (): BnbQuoteAsk => ({
    vault: VAULT,
    payer: PAYER,
    terms: TERMS,
    note: '0x01ab',
    amountIn: E18,
    keyProof: SIG65,
    path: 'permit2',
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
  const permit2 = { ...fields, path: 'permit2', typedData: { primaryType: 'PermitWitnessTransferFrom' }, nonce: '77', permit2Allowance: { needed: E18.toString(), current: '0' } }

  it('posts exactly the keys the server parses, and reads the order', async () => {
    const posted = serve(200, permit2)
    const order = await bnbQuote(quoteAsk())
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
        path: 'permit2',
        payerProof: { nonce: HASH, signature: SIG65 },
      },
    })
    expect(order).toMatchObject({ path: 'permit2', deadline: 1_796_019_868n, nonce: 77n, permit2Allowance: { needed: E18, current: 0n } })
  })

  it('names the declaration hash of the words a BNB Chain sender sees', () => {
    expect(declarationHash(BNB_DECLARATION_V1)).toBe(BNB_DECLARATION_V1_HASH)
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
