import { z } from 'zod'

const privateKey = z.string().regex(/^0x[0-9a-fA-F]{64}$/)
const httpsUrl = z.url({ protocol: /^https$/ })

/** 0.5 gwei, about 100 times Base's base fee in November 2026, so only a fee spike stops the relayer. */
export const DEFAULT_RELAYER_MAX_FEE_PER_GAS_WEI = 500_000_000n
/** 0.01 ETH a day, a testnet default. Mainnet's cap is set at the mainnet deploy. */
export const DEFAULT_RELAYER_DAILY_CAP_WEI = 10_000_000_000_000_000n

// Whole wei in plain decimal digits, so "0.5", "5e8" or " 1" fail loudly instead of meaning something else.
// The day's spend is a Redis 64-bit counter, so neither limit may pass what that counter can hold.
const MAX_WEI_SETTING = 2n ** 63n - 1n
const weiSetting = (fallback: bigint) =>
  z
    .string()
    .optional()
    .transform((value) => (value === undefined || value === '' ? fallback.toString() : value))
    .pipe(z.string().max(19).regex(/^[1-9][0-9]*$/))
    .transform((value) => BigInt(value))
    .refine((value) => value <= MAX_WEI_SETTING)

const envSchema = z.object({
  BASE_SEPOLIA_RPC: httpsUrl,
  SEPOLIA_APPROVER_KEY: privateKey,
  SEPOLIA_RELAYER_KEY: privateKey,
  RELAYER_MAX_FEE_PER_GAS_WEI: weiSetting(DEFAULT_RELAYER_MAX_FEE_PER_GAS_WEI),
  RELAYER_DAILY_CAP_WEI: weiSetting(DEFAULT_RELAYER_DAILY_CAP_WEI),
})

export type Env = Readonly<{
  BASE_SEPOLIA_RPC: string
  SEPOLIA_APPROVER_KEY: `0x${string}`
  SEPOLIA_RELAYER_KEY: `0x${string}`
  /** The highest maxFeePerGas the relayer will send with (C27). */
  RELAYER_MAX_FEE_PER_GAS_WEI: bigint
  /** The most the relayer may spend in one UTC day of chain time, L1 fee included (C27). */
  RELAYER_DAILY_CAP_WEI: bigint
}>

const envNames = Object.keys(envSchema.shape) as Array<keyof Env>
const optionalEnvNames: ReadonlySet<string> = new Set(['RELAYER_MAX_FEE_PER_GAS_WEI', 'RELAYER_DAILY_CAP_WEI'])

/**
 * Reads and checks the server's settings. Throws one error that names every missing or malformed variable.
 * The message carries names only, never a value, because two of these values are private keys and error
 * text ends up in logs. The two relayer limits are optional: unset or empty gives the default, and anything
 * else must be a whole number of wei above zero.
 */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const picked = Object.fromEntries(envNames.map((name) => [name, source[name]]))
  const parsed = envSchema.safeParse(picked)
  if (!parsed.success) throw envError(envNames, parsed.error.issues, source, optionalEnvNames)
  return Object.freeze({
    BASE_SEPOLIA_RPC: parsed.data.BASE_SEPOLIA_RPC,
    SEPOLIA_APPROVER_KEY: parsed.data.SEPOLIA_APPROVER_KEY as `0x${string}`,
    SEPOLIA_RELAYER_KEY: parsed.data.SEPOLIA_RELAYER_KEY as `0x${string}`,
    RELAYER_MAX_FEE_PER_GAS_WEI: parsed.data.RELAYER_MAX_FEE_PER_GAS_WEI,
    RELAYER_DAILY_CAP_WEI: parsed.data.RELAYER_DAILY_CAP_WEI,
  })
}

/** 0.005 ETH a day on Base mainnet: over a thousand claims at usual fees, and a small sum if something loops. */
export const DEFAULT_MAINNET_RELAYER_DAILY_CAP_WEI = 5_000_000_000_000_000n

const mainnetChainSchema = z.object({
  BASE_MAINNET_APPROVER_KEY: privateKey,
  BASE_MAINNET_RELAYER_KEY: privateKey,
  BASE_MAINNET_RELAYER_MAX_FEE_PER_GAS_WEI: weiSetting(DEFAULT_RELAYER_MAX_FEE_PER_GAS_WEI),
  BASE_MAINNET_RELAYER_DAILY_CAP_WEI: weiSetting(DEFAULT_MAINNET_RELAYER_DAILY_CAP_WEI),
})

export type MainnetChainEnv = Readonly<{
  BASE_MAINNET_APPROVER_KEY: `0x${string}`
  BASE_MAINNET_RELAYER_KEY: `0x${string}`
  /** The highest maxFeePerGas the mainnet relayer will send with (C27). */
  BASE_MAINNET_RELAYER_MAX_FEE_PER_GAS_WEI: bigint
  /** The most the mainnet relayer may spend in one UTC day of chain time, L1 fee included (C27). */
  BASE_MAINNET_RELAYER_DAILY_CAP_WEI: bigint
}>

const mainnetChainNames = Object.keys(mainnetChainSchema.shape) as Array<keyof MainnetChainEnv>
const optionalMainnetChainNames: ReadonlySet<string> = new Set(['BASE_MAINNET_RELAYER_MAX_FEE_PER_GAS_WEI', 'BASE_MAINNET_RELAYER_DAILY_CAP_WEI'])

/**
 * Reads and checks the keys and limits the server needs to act on Base mainnet. Loaded only once the mainnet
 * vault is deployed, so a server without that vault needs none of them. Throws naming each missing or
 * malformed variable, never a value. The two limits are optional, as in loadEnv.
 */
export function loadMainnetChainEnv(source: Record<string, string | undefined> = process.env): MainnetChainEnv {
  const picked = Object.fromEntries(mainnetChainNames.map((name) => [name, source[name]]))
  const parsed = mainnetChainSchema.safeParse(picked)
  if (!parsed.success) throw envError(mainnetChainNames, parsed.error.issues, source, optionalMainnetChainNames)
  return Object.freeze({
    BASE_MAINNET_APPROVER_KEY: parsed.data.BASE_MAINNET_APPROVER_KEY as `0x${string}`,
    BASE_MAINNET_RELAYER_KEY: parsed.data.BASE_MAINNET_RELAYER_KEY as `0x${string}`,
    BASE_MAINNET_RELAYER_MAX_FEE_PER_GAS_WEI: parsed.data.BASE_MAINNET_RELAYER_MAX_FEE_PER_GAS_WEI,
    BASE_MAINNET_RELAYER_DAILY_CAP_WEI: parsed.data.BASE_MAINNET_RELAYER_DAILY_CAP_WEI,
  })
}

// Blank is the same as unset, so an empty line in a settings file does not read as a malformed address.
const optionalHttpsUrl = z
  .string()
  .optional()
  .transform((value) => (value === '' ? undefined : value))
  .pipe(httpsUrl.optional())

const mainnetReadSchema = z.object({ BASE_MAINNET_RPC: httpsUrl, BASE_MAINNET_RPC_FALLBACK: optionalHttpsUrl })

export type MainnetReadEnv = Readonly<{
  BASE_MAINNET_RPC: string
  /** A second Base mainnet endpoint, asked when the first refuses or fails a request. Optional. */
  BASE_MAINNET_RPC_FALLBACK?: string
}>

const mainnetReadNames = Object.keys(mainnetReadSchema.shape) as Array<keyof MainnetReadEnv>
const optionalMainnetReadNames: ReadonlySet<string> = new Set(['BASE_MAINNET_RPC_FALLBACK'])

/**
 * Reads and checks the settings the Base mainnet price and quote reads need: the RPC endpoint, and an optional
 * second one to fall back on. No single free endpoint serves every request the server makes (one refuses event
 * lookups, another refuses simulations), so the pair covers what either alone would not. Kept apart from
 * loadEnv so a read-only job never has to load a private key. Throws naming the variable, never its value,
 * because an RPC URL can carry a provider key.
 */
export function loadMainnetReadEnv(source: Record<string, string | undefined> = process.env): MainnetReadEnv {
  const picked = Object.fromEntries(mainnetReadNames.map((name) => [name, source[name]]))
  const parsed = mainnetReadSchema.safeParse(picked)
  if (!parsed.success) throw envError(mainnetReadNames, parsed.error.issues, source, optionalMainnetReadNames)
  const fallback = parsed.data.BASE_MAINNET_RPC_FALLBACK
  return Object.freeze({ BASE_MAINNET_RPC: parsed.data.BASE_MAINNET_RPC, ...(fallback === undefined ? {} : { BASE_MAINNET_RPC_FALLBACK: fallback }) })
}

const storeSchema = z.object({
  UPSTASH_REDIS_REST_URL: httpsUrl,
  UPSTASH_REDIS_REST_TOKEN: z.string().min(1),
})

export type StoreEnv = Readonly<{ UPSTASH_REDIS_REST_URL: string; UPSTASH_REDIS_REST_TOKEN: string }>

const storeNames = Object.keys(storeSchema.shape) as Array<keyof StoreEnv>

/**
 * Reads and checks the two settings the Upstash store needs. Kept apart from loadEnv so a job that only
 * touches the store never loads a private key. Throws naming each missing or malformed variable, never its
 * value, because the token is a secret and the URL names the database.
 */
export function loadStoreEnv(source: Record<string, string | undefined> = process.env): StoreEnv {
  const picked = Object.fromEntries(storeNames.map((name) => [name, source[name]]))
  const parsed = storeSchema.safeParse(picked)
  if (!parsed.success) throw envError(storeNames, parsed.error.issues, source)
  return Object.freeze({
    UPSTASH_REDIS_REST_URL: parsed.data.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: parsed.data.UPSTASH_REDIS_REST_TOKEN,
  })
}

const identitySchema = z.object({
  NEXT_PUBLIC_PRIVY_APP_ID: z.string().regex(/^[A-Za-z0-9]{25}$/),
  IDENTITY_HASH_KEY: privateKey,
})

export type IdentityEnv = Readonly<{
  NEXT_PUBLIC_PRIVY_APP_ID: string
  IDENTITY_HASH_KEY: `0x${string}`
}>

const identityNames = Object.keys(identitySchema.shape) as Array<keyof IdentityEnv>

/**
 * Reads and checks the two settings the sign-in check needs: our Privy app id (25 letters and digits, public
 * by design, the same value the browser uses) and the identity-hashing key (0x plus 64 hex, a secret). Kept
 * apart from loadEnv so the sign-in route never loads a chain key. Throws naming each missing or malformed
 * variable, never its value.
 */
export function loadIdentityEnv(source: Record<string, string | undefined> = process.env): IdentityEnv {
  const picked = Object.fromEntries(identityNames.map((name) => [name, source[name]]))
  const parsed = identitySchema.safeParse(picked)
  if (!parsed.success) throw envError(identityNames, parsed.error.issues, source)
  return Object.freeze({
    NEXT_PUBLIC_PRIVY_APP_ID: parsed.data.NEXT_PUBLIC_PRIVY_APP_ID,
    IDENTITY_HASH_KEY: parsed.data.IDENTITY_HASH_KEY as `0x${string}`,
  })
}

function envError(
  names: readonly string[],
  issues: ReadonlyArray<{ path: readonly PropertyKey[] }>,
  source: Record<string, string | undefined>,
  optional: ReadonlySet<string> = new Set(),
): Error {
  const bad = new Set(issues.map((issue) => String(issue.path[0])))
  const missing = names.filter((name) => bad.has(name) && !optional.has(name) && (source[name] ?? '') === '')
  const malformed = names.filter((name) => bad.has(name) && (optional.has(name) || (source[name] ?? '') !== ''))
  const parts = [
    missing.length > 0 ? `missing ${missing.join(', ')}` : '',
    malformed.length > 0 ? `malformed ${malformed.join(', ')}` : '',
  ].filter((part) => part !== '')
  return new Error(`Environment variables ${parts.join('; ')}.`)
}
