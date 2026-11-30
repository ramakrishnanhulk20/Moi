import { BUY_GAS_CAP, allowanceBatch } from '@moi/base/escrow/buyCalls'
import { stockByToken } from '@moi/base/stocks'
import { parseAddress } from '@moi/escrow/registry'
import {
  moiDomain,
  poolRoute,
  receiveWithAuthorizationTypedData,
  recoverStrict,
  serverOkDigest,
  termsHash,
  type GiftTerms,
  type Purchase,
} from '@moi/escrow/typedData'
import { hashTypedData, type Address, type Hex } from 'viem'
import { FLOOR_PERCENT, ORDER_WINDOW_SECONDS } from './buyCommon.ts'
import type { BaseOrder, BuyPath, OrderCall } from './buyRequest.ts'

// Before the payer's wallet is asked to pay, this page holds Moi's order against what the sender chose here and
// against the vault's own rules (V3-C32). The server is asked to price and approve one purchase, not trusted to say
// what it is: every field the wallet would act on is rebuilt here from the sender's own choices and compared.

const CHAIN_ID = 8453

/** The least time an order may leave, by chain time, for the wallet to be asked: under this it may not land. */
export const ORDER_LEAST_SECONDS = 60

/** What the order must say: the sender's own choices, this page's key proof, chain time now and Moi's approver. */
export type OrderExpect = Readonly<{
  vault: Address
  payer: Address
  terms: GiftTerms
  note: Hex
  keyProof: Hex
  amountIn: bigint
  path: BuyPath
  nowSeconds: bigint
  /** The vault's approver, from loadBaseEscrowRecord().approver. */
  approver: Address
}>

/**
 * The first rule an order breaks. 'path': not the path asked. 'amount_in': not the amount asked. 'terms_hash': not
 * termsHash of these terms and this note. 'route': not poolRoute of the stock's tick spacing. 'deadline': less than
 * ORDER_LEAST_SECONDS or more than ORDER_WINDOW_SECONDS of chain time left. 'min_stock_out': no stock quoted, or a
 * minimum below 99 percent of it, rounded up, or above it. 'server_ok': the approval does not recover to the
 * approver over exactly this purchase. 'gas': a limit of zero or over BUY_GAS_CAP. 'calls': the two calls are not
 * allowanceBatch's byte for byte. 'typed_data': the USDC authorization is not the page's own. 'nonce': the nonce named
 * beside it is not the one the vault rebuilds.
 */
export type OrderMismatch =
  | 'path'
  | 'amount_in'
  | 'terms_hash'
  | 'route'
  | 'deadline'
  | 'min_stock_out'
  | 'server_ok'
  | 'gas'
  | 'calls'
  | 'typed_data'
  | 'nonce'

/** The USDC authorization as this page builds it, the only copy a wallet is ever handed. */
export type ReceiveTypedData = ReturnType<typeof receiveWithAuthorizationTypedData>

/**
 * An order that passed. `purchase` is what the approval covers, rebuilt here. The allowance path carries the page's
 * own two calls and the purchase's gas limit; the signed path carries the page's own USDC authorization.
 */
export type CheckedOrder =
  | Readonly<{ kind: 'ok'; path: 'allowance'; purchase: Purchase; serverOk: Hex; calls: readonly [OrderCall, OrderCall]; gasLimit: bigint }>
  | Readonly<{ kind: 'ok'; path: 'signed'; purchase: Purchase; serverOk: Hex; typedData: ReceiveTypedData }>

const sameAddress = (a: unknown, b: unknown): boolean => {
  const left = parseAddress(a)
  return left !== null && left === parseAddress(b)
}

function sameCall(given: OrderCall, built: Readonly<{ to: Address; data: Hex; value: bigint }>): boolean {
  return sameAddress(given.to, built.to) && given.data.toLowerCase() === built.data.toLowerCase() && given.value === built.value
}

function hashOf(typedData: BaseOrder & { path: 'signed' }): Hex | null {
  try {
    return hashTypedData(typedData.typedData as Parameters<typeof hashTypedData>[0])
  } catch {
    return null
  }
}

/**
 * Checks Moi's order before any wallet sees it, rule by rule in the order OrderMismatch lists them, and answers the
 * first one broken or the page's own copy of what the wallet acts on. Each check rebuilds its side from `expect`:
 * nothing in the order is passed on that was not compared to a value made here.
 */
export async function checkBaseOrder(order: BaseOrder, expect: OrderExpect): Promise<CheckedOrder | OrderMismatch> {
  if (order.path !== expect.path) return 'path'
  if (order.amountIn !== expect.amountIn) return 'amount_in'

  let terms32: Hex
  try {
    terms32 = termsHash(expect.terms, expect.note)
  } catch {
    return 'terms_hash'
  }
  if (order.termsHash.toLowerCase() !== terms32.toLowerCase()) return 'terms_hash'

  const stock = stockByToken(expect.terms.token)
  if (stock === undefined || order.route.toLowerCase() !== poolRoute(stock.tickSpacing).toLowerCase()) return 'route'

  const left = order.deadline - expect.nowSeconds
  if (left < BigInt(ORDER_LEAST_SECONDS) || left > BigInt(ORDER_WINDOW_SECONDS)) return 'deadline'

  // ceil(0.99 x stockOut), the floor decideServerOk holds the minimum to.
  const floor = (order.stockOut * FLOOR_PERCENT + 99n) / 100n
  if (order.stockOut === 0n || order.minStockOut < floor || order.minStockOut > order.stockOut) return 'min_stock_out'

  const purchase: Purchase = {
    payer: expect.payer,
    terms: terms32,
    amountIn: expect.amountIn,
    minStockOut: order.minStockOut,
    route: poolRoute(stock.tickSpacing),
    deadline: order.deadline,
  }
  let signer: Address | null
  try {
    signer = await recoverStrict(serverOkDigest(moiDomain(CHAIN_ID, expect.vault), purchase), order.serverOk)
  } catch {
    signer = null
  }
  if (signer === null || !sameAddress(signer, expect.approver)) return 'server_ok'

  if (order.path === 'allowance') {
    if (order.gas.limit <= 0n || order.gas.limit > BUY_GAS_CAP) return 'gas'
    let built: ReturnType<typeof allowanceBatch>
    try {
      built = allowanceBatch({
        vault: expect.vault,
        terms: expect.terms,
        note: expect.note,
        keyProof: expect.keyProof,
        payer: expect.payer,
        amountIn: expect.amountIn,
        minStockOut: order.minStockOut,
        route: purchase.route,
        deadline: order.deadline,
        serverOk: order.serverOk,
      })
    } catch {
      return 'calls'
    }
    const [approve, buy] = built.calls
    if (!built.ready || !sameCall(order.calls[0], approve) || !sameCall(order.calls[1], buy)) return 'calls'
    return {
      kind: 'ok',
      path: 'allowance',
      purchase,
      serverOk: order.serverOk,
      calls: [
        { to: approve.to, data: approve.data, value: approve.value },
        { to: buy.to, data: buy.data, value: buy.value },
      ],
      gasLimit: order.gas.limit,
    }
  }

  let ours: ReceiveTypedData
  try {
    ours = receiveWithAuthorizationTypedData(parseAddress(expect.vault) ?? expect.vault, purchase)
  } catch {
    return 'typed_data'
  }
  if (hashOf(order) !== hashTypedData(ours)) return 'typed_data'
  if (order.nonce.toLowerCase() !== ours.message.nonce.toLowerCase()) return 'nonce'
  return { kind: 'ok', path: 'signed', purchase, serverOk: order.serverOk, typedData: ours }
}
