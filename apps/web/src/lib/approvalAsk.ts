import { decodeFunctionData, erc20Abi, type Hex } from 'viem'

/** The amount a sender may be asked to type in their wallet, as a figure to copy and the coin it is counted in. */
export type AskAmount = Readonly<{ amount: string; symbol: string }>

/**
 * The amount an approve call allows, or null for any other call or for bytes that are not a call at all. The
 * bytes may carry a Builder Code after the arguments: the decoder reads only what the call needs.
 */
export function approveAmountOf(data: Hex): bigint | null {
  try {
    const call = decodeFunctionData({ abi: erc20Abi, data })
    return call.functionName === 'approve' ? call.args[1] : null
  } catch {
    // viem throws on a selector the token does not have and on arguments cut short; both mean "not an approve".
    return null
  }
}
