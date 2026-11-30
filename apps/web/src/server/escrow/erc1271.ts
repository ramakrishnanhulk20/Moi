import { BaseError, ExecutionRevertedError, RawContractError, encodeFunctionData, parseAbi, type Address, type Hex } from 'viem'
import type { Erc1271Check, Erc1271Verifier } from '@moi/escrow/payerProof'
import { parseAddress } from '@moi/escrow/registry'

// The contract-wallet half of the payer proof (V3-C88): plain keys and EIP-7702 keys are recovered by ECDSA in
// payerProof.ts first, and only when that fails is the payer's own contract asked. The acceptance rule is
// OpenZeppelin SignatureChecker.isValidERC1271SignatureNow's: the call succeeds and its first 32-byte word is the
// selector 0x1626ba7e, left-aligned with zero padding. Not covered: a wallet not yet deployed (ERC-6492), which has
// no code and so cannot prove itself here.

export const ERC1271_MAGIC_VALUE = '0x1626ba7e'
const MAGIC_WORD = `${ERC1271_MAGIC_VALUE}${'0'.repeat(56)}`
const erc1271Abi = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)'])
const HEX32 = /^0x[0-9a-fA-F]{64}$/
const SIGNATURE = /^0x(?:[0-9a-fA-F]{2})+$/

/** The reads the verifier makes. A viem public client fits. */
export type Erc1271Client = Readonly<{
  getChainId: () => Promise<number>
  getCode: (args: { address: Address; blockTag: 'latest' }) => Promise<Hex | undefined>
  call: (args: { to: Address; data: Hex; blockTag: 'latest'; batch: false }) => Promise<{ data?: Hex | undefined }>
}>

// A revert is the wallet's own answer, so it is a refusal. Anything else that fails is the node not answering.
function isRevert(error: unknown): boolean {
  return error instanceof BaseError && error.walk((cause) => cause instanceof ExecutionRevertedError || cause instanceof RawContractError) !== null
}

/**
 * The ERC-1271 check for chain `chainId` through `client`, at the latest block. False for a check naming another
 * chain, a payer, digest or signature that does not parse, a payer with no code, a call that reverts, and any answer
 * but the magic value. Throws, so payerProof.ts answers 'verifier_unavailable', when the RPC reports another chain
 * or fails to answer. The call is never batched into a multicall, so a revert reaches here as the node's own answer.
 */
export function makeErc1271Verifier(chainId: number, client: Erc1271Client): Erc1271Verifier {
  return async (check: Erc1271Check) => {
    if (check?.chainId !== chainId) return false
    const payer = parseAddress(check.payer)
    const { digest, signature } = check
    if (payer === null || typeof digest !== 'string' || !HEX32.test(digest) || typeof signature !== 'string' || !SIGNATURE.test(signature)) return false
    if ((await client.getChainId()) !== chainId) throw new Error('The RPC reports another chain.')
    const code: unknown = await client.getCode({ address: payer, blockTag: 'latest' })
    if (typeof code !== 'string' || code === '0x' || code === '') return false
    let answer: unknown
    try {
      const data = encodeFunctionData({ abi: erc1271Abi, functionName: 'isValidSignature', args: [digest as Hex, signature as Hex] })
      answer = (await client.call({ to: payer, data, blockTag: 'latest', batch: false })).data
    } catch (error) {
      if (isRevert(error)) return false
      throw error
    }
    return typeof answer === 'string' && answer.length >= MAGIC_WORD.length && answer.slice(0, MAGIC_WORD.length).toLowerCase() === MAGIC_WORD
  }
}
