// Not covered here: what a caller posts to each route, the network, or whether an order is right for the gift
// (orderCheck does that). These tests prove how a reply from each BNB Chain purchase route is read once it has
// arrived: an extra key or a field of the wrong kind refused as 'bad_reply', and a server refusal passed through
// with its own code only when it arrives as one.
import type { Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { readChallenge, readOrder, readPrice, readRelayed, readReply } from '../src/escrow/buyOrder.ts'

const PAYER = '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c'
const E18 = 10n ** 18n
const HASH: Hex = `0x${'ab'.repeat(32)}`
const SIG65: Hex = `0x${'11'.repeat(64)}1b`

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
