// Not covered here: what a real wallet draws for an approval. These tests prove that the amount of an approve call
// is read the same way from plain calldata and from calldata with a Builder Code after it, and that anything else
// gives no amount.
import { withBuilderCode } from '@moi/base/builderCode'
import { encodeFunctionData, erc20Abi, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { approveAmountOf } from '../src/lib/approvalAsk.ts'

const SPENDER = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const approve = (amount: bigint): Hex => encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, amount] })

describe('the amount of an approve call', () => {
  it('reads the amount from an approve call', () => {
    expect(approveAmountOf(approve(25_000_000n))).toBe(25_000_000n)
    expect(approveAmountOf(approve(0n))).toBe(0n)
    expect(approveAmountOf(approve(5_421_734_911_234_567n))).toBe(5_421_734_911_234_567n)
  })

  it('reads it the same when a Builder Code follows the call', () => {
    expect(approveAmountOf(withBuilderCode(approve(7_185_800n)))).toBe(7_185_800n)
  })

  it('gives null for a transfer call, an empty call and bytes that are not a call', () => {
    const transfer = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [SPENDER, 1n] })
    expect(approveAmountOf(transfer)).toBeNull()
    expect(approveAmountOf('0x')).toBeNull()
    expect(approveAmountOf('0xdeadbeef')).toBeNull()
    expect(approveAmountOf('0x095ea7b3')).toBeNull()
    expect(approveAmountOf(approve(1n).slice(0, 40) as Hex)).toBeNull()
  })
})
