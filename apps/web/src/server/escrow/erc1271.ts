import {
  BaseError,
  ExecutionRevertedError,
  RawContractError,
  encodeFunctionData,
  isErc6492Signature,
  parseAbi,
  parseErc6492Signature,
  type Address,
  type Hex,
} from 'viem'
import type { Erc1271Check, Erc1271Verifier } from '@moi/escrow/payerProof'
import { parseAddress } from '@moi/escrow/registry'

// The contract-wallet half of the payer proof (V3-C88): plain keys and EIP-7702 keys are recovered by ECDSA in
// payerProof.ts first, and only when that fails is the payer's own contract asked. The acceptance rule is
// OpenZeppelin SignatureChecker.isValidERC1271SignatureNow's: the call succeeds and its first 32-byte word is the
// selector 0x1626ba7e, left-aligned with zero padding. A passkey wallet has no code until its first transaction, so
// it signs with an ERC-6492 wrapper naming the factory that would deploy it; viem's universal check runs that
// factory and then the wallet's isValidSignature inside one eth_call, which deploys nothing and sends nothing.
// Not covered: the factory code an ERC-6492 wrapper names runs on the node under its own eth_call gas cap, so the
// cost of a hostile one falls on the RPC, and the payer proof's rate limits are what bound it.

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
  /** viem's universal signature check (ERC-6492): the wrapper's factory, then isValidSignature, in one eth_call. */
  verifyHash: (args: { address: Address; hash: Hex; signature: Hex }) => Promise<boolean>
}>

// A revert is the wallet's own answer, so it is a refusal. Anything else that fails is the node not answering.
function isRevert(error: unknown): boolean {
  return error instanceof BaseError && error.walk((cause) => cause instanceof ExecutionRevertedError || cause instanceof RawContractError) !== null
}

async function askDeployedWallet(client: Erc1271Client, payer: Address, digest: Hex, signature: Hex): Promise<boolean> {
  let answer: unknown
  try {
    const data = encodeFunctionData({ abi: erc1271Abi, functionName: 'isValidSignature', args: [digest, signature] })
    answer = (await client.call({ to: payer, data, blockTag: 'latest', batch: false })).data
  } catch (error) {
    if (isRevert(error)) return false
    throw error
  }
  return typeof answer === 'string' && answer.length >= MAGIC_WORD.length && answer.slice(0, MAGIC_WORD.length).toLowerCase() === MAGIC_WORD
}

// viem already reads every failed call here as a refusal, the factory's included; what is left to throw is a reply
// that is not a plain true or false, which is no proof either.
async function askUndeployedWallet(client: Erc1271Client, payer: Address, digest: Hex, signature: Hex): Promise<boolean> {
  try {
    return (await client.verifyHash({ address: payer, hash: digest, signature })) === true
  } catch {
    return false
  }
}

/**
 * The contract-wallet check for chain `chainId` through `client`, at the latest block. A payer with code is asked
 * isValidSignature over `digest`, with the signature inside an ERC-6492 wrapper when it carries one (a wallet
 * deployed since it signed). A payer with no code passes only with an ERC-6492 signature that viem's universal check
 * accepts. False for a check naming another chain; a payer, digest or signature that does not parse; a payer with no
 * code and no ERC-6492 wrapper; a call that reverts, a factory call that fails, and any answer but the magic value or
 * true. Throws, so payerProof.ts answers 'verifier_unavailable', when the RPC reports another chain, or fails to
 * answer the chain id, the code read or a deployed wallet's call. That call is never batched into a multicall, so a
 * revert reaches here as the node's own answer. Not covered: a node that drops the ERC-6492 call, which viem cannot
 * tell from a refusal and so answers false.
 */
export function makeErc1271Verifier(chainId: number, client: Erc1271Client): Erc1271Verifier {
  return async (check: Erc1271Check) => {
    if (check?.chainId !== chainId) return false
    const payer = parseAddress(check.payer)
    const { digest, signature } = check
    if (payer === null || typeof digest !== 'string' || !HEX32.test(digest) || typeof signature !== 'string' || !SIGNATURE.test(signature)) return false
    if ((await client.getChainId()) !== chainId) throw new Error('The RPC reports another chain.')
    const code: unknown = await client.getCode({ address: payer, blockTag: 'latest' })
    const wrapped = isErc6492Signature(signature)
    if (typeof code !== 'string' || code === '0x' || code === '') return wrapped ? askUndeployedWallet(client, payer, digest, signature) : false
    if (!wrapped) return askDeployedWallet(client, payer, digest, signature)
    let inner: Hex
    try {
      inner = parseErc6492Signature(signature).signature
    } catch {
      return false
    }
    return askDeployedWallet(client, payer, digest, inner)
  }
}
