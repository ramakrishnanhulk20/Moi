import { swapRouterAbi } from '@moi/base/abi/aero'
import { giftVaultAbi } from '@moi/base/abi/giftVault'
import { AERO_SWAP_ROUTER, BASE_USDC } from '@moi/base/aero'
import { withoutBuilderCode } from '@moi/base/builderCode'
import { stockByToken } from '@moi/base/stocks'
import { decodeFunctionData, encodeFunctionData, erc20Abi, isAddressEqual, zeroAddress, type Abi, type Address, type Hex } from 'viem'
import type { GiftBundle, GiftCall } from './sendRequest.ts'

// Before a wallet is asked to sign anything, this page reads the four calls the server handed over and holds
// them against what the sender chose here. A call that says anything else, to anyone else, for any other
// amount, is never shown to the wallet: the server is asked to price a gift, not trusted to spend for one.

/** Everything the four calls must say: what the sender chose, and the key this browser made for the gift. */
export type GiftIntent = Readonly<{
  buyer: Address
  stock: Address
  usdcIn: bigint
  vault: Address
  people: number
  claimKeyAddress: Address
  expiry: bigint
  note: Hex
  keyProof: Hex
}>

// The dearest call, the purchase, is capped at two million by the server. Anything far above that is not a
// limit Moi set, and a wallet would be asked to put up the fee for it.
const GAS_MOST = 3_000_000n

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

// A call is its encoding followed by Moi's Builder Code and nothing else. A decoder ignores trailing bytes, so
// the body is encoded again from what was decoded and must match byte for byte.
function decoded<const abi extends Abi>(abi: abi, call: GiftCall) {
  const body = withoutBuilderCode(call.data)
  if (body === undefined) return undefined
  try {
    const read = decodeFunctionData({ abi, data: body })
    const again = encodeFunctionData({ abi, functionName: read.functionName, args: read.args } as never)
    return same(again, body) ? read : undefined
  } catch {
    return undefined
  }
}

/**
 * What is wrong with a bundle, in one word for the log of a test, or undefined when all four calls say exactly
 * what the sender chose: the USDC allowance for the purchase and no more, the purchase paid out to the sender's
 * own wallet with the promised minimum, the stock allowance to Moi's vault for exactly the gift, and a gift
 * created with this browser's key, this stock, this many people, this expiry and this note.
 */
export function bundleFault(bundle: GiftBundle, intent: GiftIntent): string | undefined {
  const [usdcAllow, purchase, stockAllow, create] = bundle.calls
  if (bundle.calls.some((call) => call.gas <= 0n || call.gas > GAS_MOST)) return 'gas'
  if (bundle.slots !== intent.people) return 'people'
  if (bundle.amountPerSlot <= 0n || bundle.total !== bundle.amountPerSlot * BigInt(bundle.slots)) return 'total'
  // The gift is cut from the least the purchase can bring, so it can never need more than was bought.
  if (bundle.amountPerSlot !== bundle.minOut / BigInt(bundle.slots) || bundle.minOut > bundle.amountOut) return 'least'

  if (!isAddressEqual(usdcAllow.to, BASE_USDC)) return 'usdc_target'
  const allowUsdc = decoded(erc20Abi, usdcAllow)
  if (allowUsdc?.functionName !== 'approve') return 'usdc_call'
  if (!isAddressEqual(allowUsdc.args[0], AERO_SWAP_ROUTER) || allowUsdc.args[1] !== intent.usdcIn) return 'usdc_allowance'

  if (!isAddressEqual(purchase.to, AERO_SWAP_ROUTER)) return 'purchase_target'
  const swap = decoded(swapRouterAbi, purchase)
  if (swap?.functionName !== 'exactInputSingle') return 'purchase_call'
  const [terms] = swap.args
  const listed = stockByToken(intent.stock)
  if (listed === undefined || terms.tickSpacing !== listed.tickSpacing) return 'purchase_market'
  if (!isAddressEqual(terms.tokenIn, BASE_USDC) || !isAddressEqual(terms.tokenOut, intent.stock)) return 'purchase_tokens'
  if (!isAddressEqual(terms.recipient, intent.buyer)) return 'purchase_recipient'
  if (terms.amountIn !== intent.usdcIn || terms.amountOutMinimum !== bundle.minOut || terms.sqrtPriceLimitX96 !== 0n) return 'purchase_amounts'
  if (terms.deadline !== bundle.deadline) return 'purchase_deadline'

  if (!isAddressEqual(stockAllow.to, intent.stock)) return 'stock_target'
  const allowStock = decoded(erc20Abi, stockAllow)
  if (allowStock?.functionName !== 'approve') return 'stock_call'
  if (!isAddressEqual(allowStock.args[0], intent.vault) || allowStock.args[1] !== bundle.total) return 'stock_allowance'

  if (!isAddressEqual(create.to, intent.vault)) return 'gift_target'
  const gift = decoded(giftVaultAbi, create)
  if (gift?.functionName !== 'createGift') return 'gift_call'
  const [made, keyProof] = gift.args
  if (!isAddressEqual(made.token, intent.stock) || made.amountPerSlot !== bundle.amountPerSlot || made.slots !== intent.people) return 'gift_size'
  if (!isAddressEqual(made.claimKey, intent.claimKeyAddress) || !same(keyProof, intent.keyProof)) return 'gift_key'
  if (made.opensAt !== 0n || made.expiry !== intent.expiry) return 'gift_times'
  if (!isAddressEqual(made.gateToken, zeroAddress) || made.gateMin !== 0n) return 'gift_gate'
  if (!same(made.sealedNote, intent.note)) return 'gift_note'
  return undefined
}
