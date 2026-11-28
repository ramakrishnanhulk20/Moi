import { getAddress, isAddress, type Hex } from 'viem'
import { z } from 'zod'
import baseGiftVaultJson from '../../../base/contracts/deployments/base-mainnet-vault.json' with { type: 'json' }
import baseEscrowJson from '../../../base/contracts/deployments/base-mainnet-vault-v3.json' with { type: 'json' }
import baseSepoliaJson from '../../../base/contracts/deployments/base-sepolia-vault.json' with { type: 'json' }
import bnbGiftVaultJson from '../../../bnb/deployments/claims-history.json' with { type: 'json' }
import bnbEscrowJson from '../../../bnb/deployments/bnb-mainnet-vault-v3.json' with { type: 'json' }

// The deploy records every vault fact comes from, checked on load. The records are imported, not read from disk,
// so a bundled server and the browser carry them. A record that does not match its shape throws with its file
// name, so a half-written record never becomes a vault anyone can be sent to.
//
// The v3 records are held to their exact shape: a field from the old shape (vault, deployBlock, deployed,
// relayer) in a v3 record means the wrong loader is reading it (brief F5). The old records also carry deploy
// steps and rehearsal logs nothing here reads, and they are never written again, so only the fields used are held.

/** Each record's path from the repository root, as error messages name it. */
export const RECORD_FILES = Object.freeze({
  baseEscrow: 'chains/base/contracts/deployments/base-mainnet-vault-v3.json',
  bnbEscrow: 'chains/bnb/deployments/bnb-mainnet-vault-v3.json',
  baseGiftVault: 'chains/base/contracts/deployments/base-mainnet-vault.json',
  baseSepolia: 'chains/base/contracts/deployments/base-sepolia-vault.json',
  bnbGiftVault: 'chains/bnb/deployments/claims-history.json',
} as const)

/**
 * The first block holding the first BNB vault's code. No deploy record holds it: on 25 November 2026 a binary
 * search of eth_getCode found the code first at this block and absent one block earlier, and that block's only
 * contract creation names the vault (apps/web/src/lib/vaults.ts, README.md). Its address comes from
 * claims-history.json, the one record that names it.
 */
export const BNB_GIFT_VAULT_DEPLOY_BLOCK = 126_281_406n

// Lowercase or correctly checksummed, returned checksummed: the same rule as the registry's parseAddress.
const address = z
  .string()
  .refine((value) => isAddress(value, { strict: true }), 'is not an address, or its checksum is wrong')
  .transform((value) => getAddress(value))

const hash32 = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, 'is not 32 bytes of hex')
  .transform((value) => value.toLowerCase() as Hex)

const block = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER)
  .transform((value) => BigInt(value))

const unixSeconds = block

// GiftEscrow.MAX_TOKENS: the vault never lists more than 32 tokens at once.
const tokens = z
  .array(address)
  .min(1)
  .max(32)
  .refine((list) => new Set(list).size === list.length, 'lists a token twice')
  .readonly()

const escrowFields = {
  address,
  deployTx: hash32,
  block,
  deployer: address,
  owner: address,
  approver: address,
  serviceEnd: unixSeconds,
  tokens,
  runtimeBytes: z.number().int().positive(),
  sourcify: z.enum(['exact_match', 'match']),
  eip712: z.strictObject({ name: z.literal('Moi'), version: z.literal('3') }),
}

// B20GiftVault.listToken refuses a spacing of zero or less, and the vault passes it to Aero as an int24.
const tickSpacing = z
  .number()
  .int()
  .min(1)
  .max(2 ** 23 - 1)

const baseEscrowSchema = z
  .strictObject({
    ...escrowFields,
    contract: z.literal('B20GiftVault'),
    chainId: z.literal(8453),
    tickSpacings: z.array(tickSpacing).readonly(),
  })
  .refine((record) => record.tickSpacings.length === record.tokens.length, {
    message: 'needs one tick spacing per token',
    path: ['tickSpacings'],
  })

const bnbEscrowSchema = z.strictObject({
  ...escrowFields,
  contract: z.literal('BStockGiftVault'),
  chainId: z.literal(56),
  // BStockGiftVault's constructor refuses a zero code hash.
  stockCodehash: hash32.refine((value) => BigInt(value) !== 0n, 'is zero'),
})

const baseGiftVaultSchema = z.object({
  chainId: z.literal(8453),
  deployed: z.literal(true),
  vault: address,
  approver: address,
  relayer: address,
  deployBlock: block,
  serviceEnd: unixSeconds,
  tokens,
})

const baseSepoliaSchema = z.object({
  chainId: z.literal(84532),
  vault: address,
  approver: address,
  owner: address,
  deployBlock: block,
  serviceEnd: unixSeconds,
  tokenMOISTc: address,
  tokenMOISTBc: address,
})

const bnbGiftVaultSchema = z.object({
  chainId: z.literal(56),
  vault: address,
})

type WithFile<T> = Readonly<T & { file: string }>

/** The version 3 Base vault (B20GiftVault), as its deploy script recorded it. */
export type BaseEscrowRecord = WithFile<z.output<typeof baseEscrowSchema>>
/** The version 3 BNB vault (BStockGiftVault), as its deploy script recorded it. */
export type BnbEscrowRecord = WithFile<z.output<typeof bnbEscrowSchema>>
/** The first Base mainnet vault (GiftVault, domain version "2"). */
export type BaseGiftVaultRecord = WithFile<z.output<typeof baseGiftVaultSchema>>
/** The Base Sepolia test vault (GiftVault, domain version "2"). */
export type BaseSepoliaRecord = WithFile<z.output<typeof baseSepoliaSchema>>
/** The first BNB vault (GiftVault, domain version "1"), with the deploy block no record holds. */
export type BnbGiftVaultRecord = WithFile<z.output<typeof bnbGiftVaultSchema> & { deployBlock: bigint }>

function check<S extends z.ZodType>(schema: S, record: unknown, file: string, what: string): z.output<S> {
  const parsed = schema.safeParse(record)
  if (parsed.success) return parsed.data
  const problems = parsed.error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.map(String).join('.') || 'the record'} ${issue.message}`)
    .join('; ')
  throw new Error(`${file} is not ${what}: ${problems}`)
}

/** Checks a version 3 Base vault record. Throws an Error naming `file` and the first problems for any other shape. */
export function parseBaseEscrowRecord(record: unknown, file: string = RECORD_FILES.baseEscrow): BaseEscrowRecord {
  const data = check(baseEscrowSchema, record, file, 'a version 3 Base vault record')
  return Object.freeze({ ...data, file })
}

/** Checks a version 3 BNB vault record. Throws an Error naming `file` and the first problems for any other shape. */
export function parseBnbEscrowRecord(record: unknown, file: string = RECORD_FILES.bnbEscrow): BnbEscrowRecord {
  return Object.freeze({ ...check(bnbEscrowSchema, record, file, 'a version 3 BNB vault record'), file })
}

/** Checks the first Base mainnet vault's record. Throws an Error naming `file` for a record that lacks a field. */
export function parseBaseGiftVaultRecord(record: unknown, file: string = RECORD_FILES.baseGiftVault): BaseGiftVaultRecord {
  return Object.freeze({ ...check(baseGiftVaultSchema, record, file, 'a deployed Base mainnet GiftVault record'), file })
}

/** Checks the Base Sepolia vault's record. Throws an Error naming `file` for a record that lacks a field. */
export function parseBaseSepoliaRecord(record: unknown, file: string = RECORD_FILES.baseSepolia): BaseSepoliaRecord {
  return Object.freeze({ ...check(baseSepoliaSchema, record, file, 'a Base Sepolia GiftVault record'), file })
}

/** Checks the record naming the first BNB vault. Throws an Error naming `file` for one that does not. */
export function parseBnbGiftVaultRecord(record: unknown, file: string = RECORD_FILES.bnbGiftVault): BnbGiftVaultRecord {
  const data = check(bnbGiftVaultSchema, record, file, 'a record naming the first BNB Chain GiftVault')
  return Object.freeze({ ...data, deployBlock: BNB_GIFT_VAULT_DEPLOY_BLOCK, file })
}

export function loadBaseEscrowRecord(): BaseEscrowRecord {
  return parseBaseEscrowRecord(baseEscrowJson)
}

export function loadBnbEscrowRecord(): BnbEscrowRecord {
  return parseBnbEscrowRecord(bnbEscrowJson)
}

export function loadBaseGiftVaultRecord(): BaseGiftVaultRecord {
  return parseBaseGiftVaultRecord(baseGiftVaultJson)
}

export function loadBaseSepoliaRecord(): BaseSepoliaRecord {
  return parseBaseSepoliaRecord(baseSepoliaJson)
}

export function loadBnbGiftVaultRecord(): BnbGiftVaultRecord {
  return parseBnbGiftVaultRecord(bnbGiftVaultJson)
}
