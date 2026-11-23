import { fileURLToPath } from 'node:url'
import { getAddress, isAddress, type Address } from 'viem'
import { z } from 'zod'
import sepoliaRecord from '../../contracts/deployments/base-sepolia-vault.json' with { type: 'json' }

/** Where the deploy script writes its record. Scripts and tests read the file here as an independent check. */
export const sepoliaRecordPath = fileURLToPath(
  new URL('../../contracts/deployments/base-sepolia-vault.json', import.meta.url),
)

export type SepoliaDeployment = Readonly<{
  chainId: 84532
  vault: Address
  moistc: Address
  moistbc: Address
  deployBlock: bigint
}>

const address = z.string().refine((value) => isAddress(value))

const recordSchema = z.object({
  chainId: z.literal(84532),
  vault: address,
  tokenMOISTc: address,
  tokenMOISTBc: address,
  deployBlock: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
})

/**
 * The Base Sepolia vault, its two stand-in stock tokens and the block its deploy script started at, from a
 * deploy record. Addresses come back checksummed and the block as a bigint, ready for a block search.
 * Throws for a record from any other chain, an address that does not parse (a bad checksum included), or a
 * deploy block that is not a positive whole number.
 */
export function parseSepoliaDeployment(record: unknown): SepoliaDeployment {
  const parsed = recordSchema.safeParse(record)
  if (!parsed.success) throw new Error(`${sepoliaRecordPath} is not a Base Sepolia (84532) vault record.`)
  return Object.freeze({
    chainId: parsed.data.chainId,
    vault: getAddress(parsed.data.vault),
    moistc: getAddress(parsed.data.tokenMOISTc),
    moistbc: getAddress(parsed.data.tokenMOISTBc),
    deployBlock: BigInt(parsed.data.deployBlock),
  })
}

/**
 * The live Base Sepolia deployment, from the deploy script's own record so no address is ever typed by hand.
 * The record is imported rather than read from disk, so a bundled server carries it. Throws as
 * parseSepoliaDeployment does.
 */
export function loadSepoliaDeployment(): SepoliaDeployment {
  return parseSepoliaDeployment(sepoliaRecord)
}
