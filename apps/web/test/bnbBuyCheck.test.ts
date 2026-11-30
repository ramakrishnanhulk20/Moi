// Not covered here: Moi's live quote route, a real wallet, or whether a checked route still trades (Moi's relayer
// tries it before sending, and the vault judges it). The route bytes are a real Binance answer for NVDAB (30 November
// 2026); the ServerOk is signed by a stand-in approver key handed to the check. These tests prove each rule of the
// page check on its own: an honest order passes, and an order that breaks one rule is refused with that rule.
import { loadBnbEscrowRecord } from '@moi/escrow/records'
import { moiDomain, permit2BuyTypedData, serverOkDigest, termsHash, type GiftTerms, type Purchase } from '@moi/escrow/typedData'
import { getAddress, keccak256, zeroAddress, type Address, type Hex } from 'viem'
import { privateKeyToAccount, privateKeyToAddress } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import nvdab from '../../../chains/bnb/core/test/fixtures/escrow-routes/nvdab-1.json' with { type: 'json' }
import { BNB_APPROVER, checkBnbOrder, type BnbOrderExpect, type CheckedBnbOrder } from '../src/lib/bnbBuyCheck.ts'
import type { BnbOrder, BnbPermit2Order } from '../src/lib/bnbBuyRequest.ts'
import { signKeyProof } from '../src/lib/buyCommon.ts'
import { currentVaultOn } from '../src/lib/vaults.ts'

const VAULT = currentVaultOn(56)?.address as Address
const PAYER_KEY: Hex = `0x${'a1'.repeat(32)}`
const CLAIM_KEY: Hex = `0x${'c1'.repeat(32)}`
const APPROVER = privateKeyToAccount(`0x${'e1'.repeat(32)}`)
const STRANGER = privateKeyToAccount(`0x${'e2'.repeat(32)}`)
const PAYER = privateKeyToAddress(PAYER_KEY)
const NVDAB = getAddress(nvdab.token)
const ROUTE = nvdab.swap.tx.data.toLowerCase() as Hex
const AMOUNT_IN = BigInt(nvdab.amountIn)
const NOW = BigInt(nvdab.block.timestamp)
const STOCK_OUT = 6_610_307_176_409_894n
const FLOOR = (STOCK_OUT * 99n + 99n) / 100n
const NOTE: Hex = '0x01ab'
const TERMS: GiftTerms = { token: NVDAB, slots: 1, opensAt: 0n, expiry: NOW + 604_800n, gateToken: zeroAddress, gateMin: 0n, claimKey: privateKeyToAddress(CLAIM_KEY) }
const KEY_PROOF = await signKeyProof(CLAIM_KEY, 56, VAULT, PAYER)

type Over = Partial<{ deadline: bigint; minStockOut: bigint; signer: typeof APPROVER; nonce: bigint; amountIn: bigint }>

const wire = <T>(value: T): unknown => JSON.parse(JSON.stringify(value, (_key, item: unknown) => (typeof item === 'bigint' ? item.toString() : item)))

function expectFor(): BnbOrderExpect {
  return { vault: VAULT, payer: PAYER, terms: TERMS, note: NOTE, keyProof: KEY_PROOF, amountIn: AMOUNT_IN, path: 'permit2', nowSeconds: NOW }
}

async function parts(over: Over) {
  const deadline = over.deadline ?? NOW + 300n
  const minStockOut = over.minStockOut ?? FLOOR
  const routeHash = keccak256(ROUTE)
  const terms = termsHash(TERMS, NOTE)
  const purchase: Purchase = { payer: PAYER, terms, amountIn: AMOUNT_IN, minStockOut, route: routeHash, deadline }
  const serverOk = (await (over.signer ?? APPROVER).sign({ hash: serverOkDigest(moiDomain(56, VAULT), purchase) })).toLowerCase() as Hex
  const fields = { kind: 'order' as const, block: 1n, deadline, amountIn: over.amountIn ?? AMOUNT_IN, minStockOut, stockOut: STOCK_OUT, routeHash, termsHash: terms, serverOk }
  return { fields, purchase }
}

async function permit2(over: Over = {}): Promise<BnbPermit2Order> {
  const { fields, purchase } = await parts(over)
  const nonce = over.nonce ?? 77n
  return { ...fields, path: 'permit2', typedData: wire(permit2BuyTypedData(VAULT, purchase, nonce)), nonce, permit2Allowance: { needed: AMOUNT_IN, current: 0n } }
}

const check = (order: BnbOrder, now = NOW) => checkBnbOrder(order, { ...expectFor(), nowSeconds: now }, APPROVER.address)

describe('checkBnbOrder', () => {
  it('passes an honest order, and hands the wallet the page\'s own Permit2 copy', async () => {
    const p = (await check(await permit2())) as CheckedBnbOrder
    expect(p).toMatchObject({ path: 'permit2', deadline: NOW + 300n })
    expect(p.typedData).toEqual(permit2BuyTypedData(VAULT, p.purchase, 77n))
  })

  it('refuses an order on any path but Permit2', async () => {
    expect(await check({ ...(await permit2()), path: 'allowance' } as unknown as BnbOrder)).toBe('wrong_path')
  })

  it('refuses an order for another amount', async () => {
    expect(await check(await permit2({ amountIn: AMOUNT_IN + 1n }))).toBe('wrong_amount')
  })

  it('refuses an order whose terms hash is not this gift and note', async () => {
    const order = await permit2()
    expect(await check({ ...order, termsHash: termsHash(TERMS, '0x') })).toBe('wrong_terms')
  })

  it('refuses a deadline under 60 s from chain time, and passes 60', async () => {
    const order = await permit2({ deadline: NOW + 60n })
    expect(await check(order, NOW + 1n)).toBe('deadline_too_soon')
    expect(typeof (await check(order))).toBe('object')
  })

  it('refuses a deadline over 600 s from chain time, and passes 600', async () => {
    const order = await permit2({ deadline: NOW + 600n })
    expect(await check(order, NOW - 1n)).toBe('deadline_too_far')
    expect(typeof (await check(order))).toBe('object')
  })

  it('refuses a floor under 99 percent of the quote or over it, and passes 99 percent rounded up', async () => {
    expect(await check(await permit2({ minStockOut: FLOOR - 1n }))).toBe('loose_floor')
    expect(await check(await permit2({ minStockOut: STOCK_OUT + 1n }))).toBe('loose_floor')
    expect(typeof (await check(await permit2({ minStockOut: FLOOR })))).toBe('object')
  })

  it('refuses a ServerOk from another key or over another purchase', async () => {
    expect(await check(await permit2({ signer: STRANGER }))).toBe('bad_server_ok')
    const order = await permit2()
    const other = await permit2({ minStockOut: FLOOR + 1n })
    expect(await check({ ...order, serverOk: other.serverOk })).toBe('bad_server_ok')
    expect(await check({ ...order, serverOk: `0x${'00'.repeat(65)}` })).toBe('bad_server_ok')
  })

  it('refuses a Permit2 message that is not the page\'s own copy', async () => {
    const order = await permit2()
    const typed = order.typedData as { domain: object; types: { MoiBuy: object[] }; message: { spender: string; nonce: string; witness: object } }
    for (const bad of [
      { ...typed, message: { ...typed.message, spender: STRANGER.address } },
      { ...typed, message: { ...typed.message, nonce: '78' } },
      { ...typed, message: { ...typed.message, witness: { ...typed.message.witness, extra: '1' } } },
      { ...typed, domain: { ...typed.domain, chainId: 1 } },
      { ...typed, types: { ...typed.types, MoiBuy: typed.types.MoiBuy.slice(1) } },
    ]) {
      expect(await check({ ...order, typedData: bad })).toBe('wrong_typed_data')
    }
    expect(await check({ ...order, nonce: 78n })).toBe('wrong_typed_data')
  })

  it('refuses a Permit2 order that needs another amount allowed', async () => {
    const order = await permit2()
    expect(await check({ ...order, permit2Allowance: { needed: AMOUNT_IN - 1n, current: 0n } })).toBe('wrong_permit2_need')
  })

  it('holds every ServerOk to the deploy record\'s approver unless told otherwise', async () => {
    expect(BNB_APPROVER).toBe(getAddress(loadBnbEscrowRecord().approver))
    expect(await checkBnbOrder(await permit2(), expectFor())).toBe('bad_server_ok')
  })
})
