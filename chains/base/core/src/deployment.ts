import { fileURLToPath } from 'node:url'
import { getAddress, isAddress, type Address } from 'viem'
import { z } from 'zod'
import mainnetRecord from '../../contracts/deployments/base-mainnet-vault.json' with { type: 'json' }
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

/** Where the mainnet deploy script writes its record. Until it has run, the file says `deployed: false`. */
export const mainnetRecordPath = fileURLToPath(
  new URL('../../contracts/deployments/base-mainnet-vault.json', import.meta.url),
)

export type MainnetDeployment = Readonly<{
  chainId: 8453
  vault: Address
  /** The approver the vault was deployed with. The vault itself is asked for the one in effect now. */
  approver: Address
  /** The relayer address named at the deploy, so a server holding another relayer key is caught at start-up. */
  relayer: Address
  deployBlock: bigint
  /** The tokens the vault was deployed listing, in the vault's own order. */
  tokens: readonly Address[]
}>

const mainnetSchema = z.discriminatedUnion('deployed', [
  z.object({ chainId: z.literal(8453), deployed: z.literal(false) }),
  z.object({
    chainId: z.literal(8453),
    deployed: z.literal(true),
    vault: address,
    approver: address,
    relayer: address,
    deployBlock: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    tokens: z.array(address).min(1).max(32),
  }),
])

/**
 * The Base mainnet vault from a deploy record, or null for a record that says the vault is not deployed yet.
 * Addresses come back checksummed and the block as a bigint. Throws for a record from any other chain, a
 * record that claims a deployment and lacks a field, an address that does not parse (a bad checksum included)
 * or a deploy block that is not a positive whole number: a half-written record never reads as "not deployed".
 */
export function parseMainnetDeployment(record: unknown): MainnetDeployment | null {
  const parsed = mainnetSchema.safeParse(record)
  if (!parsed.success) throw new Error(`${mainnetRecordPath} is not a Base mainnet (8453) vault record.`)
  if (!parsed.data.deployed) return null
  return Object.freeze({
    chainId: parsed.data.chainId,
    vault: getAddress(parsed.data.vault),
    approver: getAddress(parsed.data.approver),
    relayer: getAddress(parsed.data.relayer),
    deployBlock: BigInt(parsed.data.deployBlock),
    tokens: Object.freeze(parsed.data.tokens.map((token) => getAddress(token))),
  })
}

/**
 * The live Base mainnet deployment, or null until the deploy script has run. Read from the script's own
 * record, so no address is typed by hand, and imported so a bundled server carries it. Throws as
 * parseMainnetDeployment does.
 */
export function loadMainnetDeployment(): MainnetDeployment | null {
  return parseMainnetDeployment(mainnetRecord)
}
