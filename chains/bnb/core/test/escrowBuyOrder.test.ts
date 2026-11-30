// Not covered here: the network, the challenge body (each caller writes its three fields itself), or whether an
// order is right for the gift (orderCheck does that). These tests prove the price, quote and relay bodies field for
// field, and how a reply from each BNB Chain purchase route is read once it has arrived: an extra key or a field of
// the wrong kind refused as 'bad_reply', and a server refusal passed through with its own code only when it arrives
// as one.
import type { GiftTerms } from '@moi/escrow/typedData'
import type { Address, Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { priceBody, quoteBody, readChallenge, readOrder, readPrice, readRelayed, readReply, relayBody } from '../src/escrow/buyOrder.ts'
import { BNB_DECLARATION_V1_HASH } from '../src/escrow/region.ts'

const PAYER = '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c'
const VAULT: Address = '0x550B6Daa1559D044440dCb64403047698B7fDB37'
const NVDAB: Address = '0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436'
const KEY_ADDRESS: Address = '0x2FbE5d18a830ABF220ccf3c4E74253Ef91496B41'
const ZERO: Address = '0x0000000000000000000000000000000000000000'
const E18 = 10n ** 18n
const HASH: Hex = `0x${'ab'.repeat(32)}`
const SIG65: Hex = `0x${'11'.repeat(64)}1b`

const TERMS: GiftTerms = { token: NVDAB, slots: 1, opensAt: 0n, expiry: 1_800_000_000n, gateToken: ZERO, gateMin: 0n, claimKey: KEY_ADDRESS }
const TERMS_TEXT = { token: NVDAB, slots: 1, opensAt: '0', expiry: '1800000000', gateToken: ZERO, gateMin: '0', claimKey: KEY_ADDRESS }

describe('priceBody', () => {
  it('writes the five fields the price route reads, the amount as decimal text', () => {
    expect(priceBody({ vault: VAULT, token: NVDAB, slots: 2, amountIn: E18 })).toEqual({ chainId: 56, vault: VAULT, token: NVDAB, slots: 2, amountIn: '1000000000000000000' })
  })
})

describe('quoteBody', () => {
  it('writes exactly the keys parseQuoteBody reads, with the declaration hash lowercased', () => {
    const body = quoteBody({ vault: VAULT, payer: PAYER, terms: TERMS, note: '0x01ab', amountIn: E18, keyProof: SIG65, path: 'permit2', payerProof: { nonce: HASH, signature: SIG65 } })
    expect(body).toEqual({
      chainId: 56,
      vault: VAULT,
      payer: PAYER,
      terms: TERMS_TEXT,
      note: '0x01ab',
      amountIn: '1000000000000000000',
      declarationHash: BNB_DECLARATION_V1_HASH.toLowerCase(),
      keyProof: SIG65,
      path: 'permit2',
      payerProof: { nonce: HASH, signature: SIG65 },
    })
  })
})

describe('relayBody', () => {
  it('writes exactly the keys parseRelayBody reads, every number as decimal text and the route by its hash', () => {
    const body = relayBody({
      vault: VAULT,
      terms: TERMS,
      note: '0x',
      keyProof: SIG65,
      buy: { payer: PAYER, amountIn: E18, minStockOut: 6_544_204_104_645_796n, deadline: 1_796_019_868n },
      routeHash: HASH,
      permitNonce: 77n,
      permitSignature: SIG65,
      serverOk: SIG65,
    })
    expect(body).toEqual({
      chainId: 56,
      vault: VAULT,
      terms: TERMS_TEXT,
      note: '0x',
      keyProof: SIG65,
      buy: { payer: PAYER, amountIn: '1000000000000000000', minStockOut: '6544204104645796', deadline: '1796019868' },
      routeHash: HASH,
      permitNonce: '77',
      permitSignature: SIG65,
      serverOk: SIG65,
    })
  })
})

const price = (slots: number) => (body: unknown) => readPrice(body, slots)
const permit2Order = (body: unknown) => readOrder(body, 'permit2')

describe('readPrice', () => {
  const good = { kind: 'price', block: '136565146', stockOut: '6610307176409894', minStockOut: '6544204104645796', sharesPerSlotAtLeast: '3272102052322898' }

  it('refuses an extra key', () => {
    expect(readReply(200, { ...good, route: '0xad43f73d' }, price(2))).toEqual({ kind: 'refused', code: 'bad_reply' })
  })

  it('refuses a wrong type, and a price that does not add up', () => {
    expect(readReply(200, { ...good, stockOut: 6_610_307_176_409_894 }, price(2))).toEqual({ kind: 'refused', code: 'bad_reply' })
    expect(readReply(200, { ...good, sharesPerSlotAtLeast: '6544204104645796' }, price(2))).toEqual({ kind: 'refused', code: 'bad_reply' })
    expect(readReply(200, { ...good, minStockOut: '6610307176409895', sharesPerSlotAtLeast: '3305153588204947' }, price(2))).toEqual({ kind: 'refused', code: 'bad_reply' })
  })

  it('passes a server refusal through, and nothing that is not a code', () => {
    expect(readReply(409, { kind: 'refused', code: 'price:bad_token' }, price(1))).toEqual({ kind: 'refused', code: 'price:bad_token' })
    expect(readReply(502, { kind: 'refused', code: 'Upstream said <b>no</b>' }, price(1))).toEqual({ kind: 'refused', code: 'bad_reply' })
    expect(readReply(200, { kind: 'refused', code: 'price:bad_token' }, price(1))).toEqual({ kind: 'refused', code: 'bad_reply' })
  })
})

describe('readChallenge', () => {
  const typedData = { domain: { name: 'Moi' }, message: { payer: PAYER } }

  it('refuses an extra key', () => {
    expect(readReply(200, { kind: 'challenge', typedData, session: 'abc' }, readChallenge)).toEqual({ kind: 'refused', code: 'bad_reply' })
  })

  it('refuses a wrong type', () => {
    expect(readReply(200, { kind: 'order', typedData }, readChallenge)).toEqual({ kind: 'refused', code: 'bad_reply' })
  })

  it('passes a server refusal through', () => {
    expect(readReply(403, { kind: 'refused', code: 'blocked_place' }, readChallenge)).toEqual({ kind: 'refused', code: 'blocked_place' })
  })
})

describe('readOrder', () => {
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

  it('refuses an extra key, and an order on another path', () => {
    expect(readReply(200, { ...permit2, routerCallData: '0xad43f73d' }, permit2Order)).toEqual({ kind: 'refused', code: 'bad_reply' })
    expect(readReply(200, { ...permit2, path: 'allowance' }, permit2Order)).toEqual({ kind: 'refused', code: 'bad_reply' })
  })

  it('refuses a wrong type', () => {
    for (const bad of [
      { ...permit2, deadline: 1_796_019_868 },
      { ...permit2, serverOk: SIG65.slice(0, -2) },
      { ...permit2, nonce: '0x4d' },
    ]) {
      expect(readReply(200, bad, permit2Order)).toEqual({ kind: 'refused', code: 'bad_reply' })
    }
  })

  it('passes a server refusal through', () => {
    expect(readReply(409, { kind: 'refused', code: 'approval:price_off' }, permit2Order)).toEqual({ kind: 'refused', code: 'approval:price_off' })
  })
})

describe('readRelayed', () => {
  const sent = { kind: 'sent', hash: HASH, blockNumber: '136565160', bought: { giftId: '7', amountIn: E18.toString(), received: '6600000000000000' }, reused: false }

  it('refuses an extra key', () => {
    expect(readReply(200, { ...sent, bought: { ...sent.bought, remainder: '0' } }, readRelayed)).toEqual({ kind: 'refused', code: 'bad_reply' })
  })

  it('refuses a wrong type', () => {
    expect(readReply(200, { ...sent, reused: 'false' }, readRelayed)).toEqual({ kind: 'refused', code: 'bad_reply' })
  })
})
