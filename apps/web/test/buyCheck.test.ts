// Not covered here: Moi's live quote route, the vault's own checks on chain, or a wallet signing what passes. These
// tests prove the page's check of a Base order before any wallet sees it: an honest order passes on both paths, and
// every rule, broken alone in an order that is otherwise signed and built exactly as the server builds it, is caught
// with its own code. The signed path hands back the page's own USDC authorization, never the server's copy.
import { allowanceBatch, BUY_GAS_CAP } from '@moi/base/escrow/buyCalls'
import { LAUNCH_STOCKS } from '@moi/base/stocks'
import { moiDomain, poolRoute, receiveWithAuthorizationTypedData, serverOkDigest, termsHash, type GiftTerms, type Purchase } from '@moi/escrow/typedData'
import { encodeFunctionData, erc20Abi, hashTypedData, zeroAddress, type Address, type Hex } from 'viem'
import { privateKeyToAccount, privateKeyToAddress } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { checkBaseOrder, type OrderExpect } from '../src/lib/buyCheck.ts'
import { signKeyProof } from '../src/lib/buyCommon.ts'
import type { BaseOrder, BuyPath } from '../src/lib/buyRequest.ts'
import { currentVaultOn } from '../src/lib/vaults.ts'

const VAULT = currentVaultOn(8453)?.address as Address
const PAYER: Address = '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c'
const APPROVER_KEY: Hex = `0x${'5a'.repeat(32)}`
const STRANGER_KEY: Hex = `0x${'6b'.repeat(32)}`
const CLAIM_KEY: Hex = `0x${'c1'.repeat(32)}`
const TOKEN = LAUNCH_STOCKS[0]?.token as Address
const NOW = 1_795_000_000n
const AMOUNT_IN = 5_000_000n
const NOTE: Hex = '0xabcdef'
const TERMS: GiftTerms = { token: TOKEN, slots: 2, opensAt: 0n, expiry: 1_800_000_000n, gateToken: zeroAddress, gateMin: 0n, claimKey: privateKeyToAddress(CLAIM_KEY) }
const KEY_PROOF = await signKeyProof(CLAIM_KEY, 8453, VAULT, PAYER)

type Shape = Partial<{ stockOut: bigint; minStockOut: bigint; deadline: bigint; route: Hex; signer: Hex; limit: bigint }>

// An order exactly as buy-quote builds it, with every signature and call made from the values given.
async function orderFor(path: BuyPath, shape: Shape = {}): Promise<BaseOrder> {
  const stockOut = shape.stockOut ?? 1_000_000n
  const minStockOut = shape.minStockOut ?? 990_000n
  const deadline = shape.deadline ?? NOW + 300n
  const route = shape.route ?? poolRoute(10)
  const purchase: Purchase = { payer: PAYER, terms: termsHash(TERMS, NOTE), amountIn: AMOUNT_IN, minStockOut, route, deadline }
  const serverOk = await privateKeyToAccount(shape.signer ?? APPROVER_KEY).sign({ hash: serverOkDigest(moiDomain(8453, VAULT), purchase) })
  const common = { kind: 'order', blockNumber: 40_000_000n, deadline, amountIn: AMOUNT_IN, minStockOut, stockOut, priceImpactBps: 12n, route, termsHash: purchase.terms, serverOk } as const
  if (path === 'signed') {
    const typedData = receiveWithAuthorizationTypedData(VAULT, purchase)
    return { ...common, path, typedData, nonce: typedData.message.nonce }
  }
  const batch = allowanceBatch({ vault: VAULT, terms: TERMS, note: NOTE, keyProof: KEY_PROOF, payer: PAYER, amountIn: AMOUNT_IN, minStockOut, route, deadline, serverOk })
  return { ...common, path, calls: batch.calls, gas: { estimate: 600_000n, limit: shape.limit ?? 900_000n, used: 620_000n, approveUsed: 46_000n } }
}

const expectFor = (path: BuyPath, over: Partial<OrderExpect> = {}): OrderExpect => ({
  vault: VAULT,
  payer: PAYER,
  terms: TERMS,
  note: NOTE,
  keyProof: KEY_PROOF,
  amountIn: AMOUNT_IN,
  path,
  nowSeconds: NOW,
  approver: privateKeyToAddress(APPROVER_KEY),
  ...over,
})

describe('checkBaseOrder', () => {
  it('passes an honest order on both paths', async () => {
    const allowance = await checkBaseOrder(await orderFor('allowance'), expectFor('allowance'))
    expect(allowance).toMatchObject({ kind: 'ok', path: 'allowance', gasLimit: 900_000n })
    const signed = await checkBaseOrder(await orderFor('signed'), expectFor('signed'))
    expect(signed).toMatchObject({ kind: 'ok', path: 'signed' })
  })

  it('the signed path answers the page\'s own USDC authorization', async () => {
    const order = await orderFor('signed')
    const checked = await checkBaseOrder(order, expectFor('signed'))
    if (typeof checked === 'string' || checked.path !== 'signed' || order.path !== 'signed') throw new Error('An honest signed order was refused.')
    expect(checked.typedData).not.toBe(order.typedData)
    expect(hashTypedData(checked.typedData)).toBe(hashTypedData(order.typedData as Parameters<typeof hashTypedData>[0]))
    expect(checked.typedData.message).toMatchObject({ from: PAYER, to: VAULT, value: AMOUNT_IN, validAfter: 0n, validBefore: NOW + 300n })
  })

  it('refuses an order for another path', async () => {
    expect(await checkBaseOrder(await orderFor('signed'), expectFor('allowance'))).toBe('path')
  })

  it('refuses an order for another amount', async () => {
    expect(await checkBaseOrder({ ...(await orderFor('allowance')), amountIn: AMOUNT_IN + 1n }, expectFor('allowance'))).toBe('amount_in')
  })

  it('refuses an order whose terms hash is not these terms and this note', async () => {
    const other = termsHash(TERMS, '0xabcdee')
    expect(await checkBaseOrder({ ...(await orderFor('allowance')), termsHash: other }, expectFor('allowance'))).toBe('terms_hash')
  })

  it('refuses an order on another route', async () => {
    expect(await checkBaseOrder(await orderFor('allowance', { route: poolRoute(60) }), expectFor('allowance'))).toBe('route')
  })

  it('refuses a deadline under 60 s or over 600 s of chain time away', async () => {
    const order = await orderFor('allowance')
    expect(await checkBaseOrder(order, expectFor('allowance', { nowSeconds: NOW + 241n }))).toBe('deadline')
    expect(await checkBaseOrder(order, expectFor('allowance', { nowSeconds: NOW + 240n }))).toMatchObject({ kind: 'ok' })
    expect(await checkBaseOrder(order, expectFor('allowance', { nowSeconds: NOW - 301n }))).toBe('deadline')
    expect(await checkBaseOrder(order, expectFor('allowance', { nowSeconds: NOW - 300n }))).toMatchObject({ kind: 'ok' })
  })

  it('refuses a minimum below 99 percent of the quote, rounded up, or above the quote', async () => {
    expect(await checkBaseOrder(await orderFor('allowance', { stockOut: 1_001n, minStockOut: 990n }), expectFor('allowance'))).toBe('min_stock_out')
    expect(await checkBaseOrder(await orderFor('allowance', { stockOut: 1_001n, minStockOut: 991n }), expectFor('allowance'))).toMatchObject({ kind: 'ok' })
    expect(await checkBaseOrder(await orderFor('allowance', { stockOut: 1_000n, minStockOut: 1_001n }), expectFor('allowance'))).toBe('min_stock_out')
    expect(await checkBaseOrder(await orderFor('signed', { stockOut: 0n, minStockOut: 0n }), expectFor('signed'))).toBe('min_stock_out')
  })

  it('refuses an approval that is not the approver\'s over exactly this purchase', async () => {
    expect(await checkBaseOrder(await orderFor('allowance', { signer: STRANGER_KEY }), expectFor('allowance'))).toBe('server_ok')
    expect(await checkBaseOrder(await orderFor('signed', { signer: STRANGER_KEY }), expectFor('signed'))).toBe('server_ok')
  })

  it('refuses a gas limit over 2,000,000', async () => {
    expect(BUY_GAS_CAP).toBe(2_000_000n)
    expect(await checkBaseOrder(await orderFor('allowance', { limit: BUY_GAS_CAP + 1n }), expectFor('allowance'))).toBe('gas')
    expect(await checkBaseOrder(await orderFor('allowance', { limit: BUY_GAS_CAP }), expectFor('allowance'))).toMatchObject({ kind: 'ok' })
  })

  it('refuses calls that are not allowanceBatch\'s byte for byte', async () => {
    const order = await orderFor('allowance')
    if (order.path !== 'allowance') throw new Error('Not an allowance order.')
    const [approve, buy] = order.calls
    const bigger = { ...approve, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [VAULT, AMOUNT_IN + 1n] }) }
    expect(await checkBaseOrder({ ...order, calls: [bigger, buy] }, expectFor('allowance'))).toBe('calls')
    expect(await checkBaseOrder({ ...order, calls: [approve, { ...buy, data: `${buy.data}00` }] }, expectFor('allowance'))).toBe('calls')
    expect(await checkBaseOrder({ ...order, calls: [approve, { ...buy, value: 1n }] }, expectFor('allowance'))).toBe('calls')
    expect(await checkBaseOrder(order, expectFor('allowance', { keyProof: await signKeyProof(STRANGER_KEY, 8453, VAULT, PAYER) }))).toBe('calls')
  })

  it('refuses a USDC authorization that is not the page\'s own', async () => {
    const order = await orderFor('signed')
    if (order.path !== 'signed') throw new Error('Not a signed order.')
    const message = { ...order.typedData.message, value: AMOUNT_IN + 1n }
    expect(await checkBaseOrder({ ...order, typedData: { ...order.typedData, message } }, expectFor('signed'))).toBe('typed_data')
    const domain = { ...order.typedData.domain, verifyingContract: VAULT }
    expect(await checkBaseOrder({ ...order, typedData: { ...order.typedData, domain } }, expectFor('signed'))).toBe('typed_data')
  })

  it('refuses a nonce that is not the one the vault rebuilds', async () => {
    const order = await orderFor('signed')
    if (order.path !== 'signed') throw new Error('Not a signed order.')
    expect(await checkBaseOrder({ ...order, nonce: `0x${'ee'.repeat(32)}` }, expectFor('signed'))).toBe('nonce')
  })
})
