import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { maxUint256, maxUint64, zeroAddress, type Address, type Hex } from 'viem'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import { assertChainId, makePublicClient } from '../src/chain.ts'
import { loadSepoliaDeployment } from '../src/deployment.ts'
import { loadEnv } from '../src/env.ts'
import { readProjectEnv } from './project-env.ts'

export const vectorsPath = fileURLToPath(new URL('../test/vectors/eip712-sepolia.json', import.meta.url))

const ALL_F: Address = '0xFFfFfFffFFfffFFfFFfFFFFFffFFFffffFfFFFfF'
const DEAD: Address = '0x000000000000000000000000000000000000dEaD'
const ONE: Address = '0x0000000000000000000000000000000000000001'
const SEPOLIA_OWNER: Address = '0x874068141B2EC5b49215ec532689fe10091DBdf2'
const SEPOLIA_RECIPIENT_A: Address = '0x7B6b560F8b3F765F41A05ab0854014D8F693920d'

// Edges of every field (zero, one, the type's maximum) plus addresses the rehearsal really used.
export const vectorInputs = {
  keyProof: [{ sender: zeroAddress }, { sender: ONE }, { sender: SEPOLIA_OWNER }, { sender: ALL_F }],
  claim: [
    { giftId: 1n, recipient: SEPOLIA_RECIPIENT_A },
    { giftId: 0n, recipient: zeroAddress },
    { giftId: maxUint256, recipient: ALL_F },
    { giftId: 123_456_789n, recipient: DEAD },
  ],
  decline: [{ giftId: 0n }, { giftId: 1n }, { giftId: maxUint64 + 1n }, { giftId: maxUint256 }],
  approval: [
    { giftId: 1n, recipient: SEPOLIA_RECIPIENT_A, deadline: 1_794_805_592n },
    { giftId: 0n, recipient: zeroAddress, deadline: 0n },
    { giftId: maxUint256, recipient: ALL_F, deadline: maxUint64 },
    { giftId: 42n, recipient: DEAD, deadline: 1n },
  ],
}

export type Vectors = {
  chainId: number
  vault: Address
  blockNumber: string
  keyProof: Array<{ sender: Address; digest: Hex }>
  claim: Array<{ giftId: string; recipient: Address; digest: Hex }>
  decline: Array<{ giftId: string; digest: Hex }>
  approval: Array<{ giftId: string; recipient: Address; deadline: string; digest: Hex }>
}

/** Asks the live vault for all sixteen digests at one block, so the file is one consistent snapshot. */
export async function readLiveVectors(
  client: ReturnType<typeof makePublicClient>,
  vault: Address,
  blockNumber: bigint,
): Promise<Vectors> {
  const at = { address: vault, abi: giftVaultAbi, blockNumber } as const
  const [keyProof, claim, decline, approval] = await Promise.all([
    Promise.all(
      vectorInputs.keyProof.map(async ({ sender }) => ({
        sender,
        digest: await client.readContract({ ...at, functionName: 'keyProofDigest', args: [sender] }),
      })),
    ),
    Promise.all(
      vectorInputs.claim.map(async ({ giftId, recipient }) => ({
        giftId: giftId.toString(),
        recipient,
        digest: await client.readContract({ ...at, functionName: 'claimDigest', args: [giftId, recipient] }),
      })),
    ),
    Promise.all(
      vectorInputs.decline.map(async ({ giftId }) => ({
        giftId: giftId.toString(),
        digest: await client.readContract({ ...at, functionName: 'declineDigest', args: [giftId] }),
      })),
    ),
    Promise.all(
      vectorInputs.approval.map(async ({ giftId, recipient, deadline }) => ({
        giftId: giftId.toString(),
        recipient,
        deadline: deadline.toString(),
        digest: await client.readContract({
          ...at,
          functionName: 'approvalDigest',
          args: [giftId, recipient, deadline],
        }),
      })),
    ),
  ])
  const chainId = await client.getChainId()
  return { chainId, vault, blockNumber: blockNumber.toString(), keyProof, claim, decline, approval }
}

async function main(): Promise<void> {
  const env = loadEnv(readProjectEnv())
  const deployment = loadSepoliaDeployment()
  const client = makePublicClient('base-sepolia', env.BASE_SEPOLIA_RPC)
  await assertChainId(client, deployment.chainId)
  const blockNumber = await client.getBlockNumber()
  const vectors = await readLiveVectors(client, deployment.vault, blockNumber)
  writeFileSync(vectorsPath, `${JSON.stringify(vectors, null, 2)}\n`)
  console.log(`gen-vectors: wrote 16 digests from vault ${deployment.vault} at block ${blockNumber}`)
  console.log(`gen-vectors: ${vectorsPath}`)
}

// prove-core-sepolia imports readLiveVectors, so the file is written only when this script is run directly.
const entry = process.argv[1]
if (entry !== undefined && resolve(entry).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  await main()
}
