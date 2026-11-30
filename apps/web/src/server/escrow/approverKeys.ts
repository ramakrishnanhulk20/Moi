import 'server-only'
import { isAddressEqual, type Address } from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { loadBaseEscrowRecord, loadBnbEscrowRecord, type BaseEscrowRecord, type BnbEscrowRecord } from '@moi/escrow/records'
import { parseAddress } from '@moi/escrow/registry'

// Each version 3 vault has its own approver key (V3-C81), which signs its claim approvals and its ServerOks. Before
// a chain's escrow routes serve anything, that key, the address its setting names, the deploy record and the vault's
// approver() on chain must be one address (ruling 23), the vault's owner must be no key this server holds, and the
// key must differ from every other key the server holds (V3-C67). A key the server holds is any setting whose value
// reads as a private key, whatever the setting is called, so a key added under a new name is never missed. A failure
// stops that chain's escrow routes only. Every problem names settings and fixed text, never a value: these lines end
// up in logs.

export type EscrowChain = 'base' | 'bnb'

type ChainSettings = Readonly<{
  label: string
  chainId: number
  key: 'BASE_VAULT_APPROVER_KEY' | 'BNB_VAULT_APPROVER_KEY'
  address: 'BASE_VAULT_APPROVER' | 'BNB_VAULT_APPROVER'
  record: () => BaseEscrowRecord | BnbEscrowRecord
}>

const CHAINS: Readonly<Record<EscrowChain, ChainSettings>> = {
  base: { label: 'Base', chainId: 8453, key: 'BASE_VAULT_APPROVER_KEY', address: 'BASE_VAULT_APPROVER', record: loadBaseEscrowRecord },
  bnb: { label: 'BNB Chain', chainId: 56, key: 'BNB_VAULT_APPROVER_KEY', address: 'BNB_VAULT_APPROVER', record: loadBnbEscrowRecord },
}

/**
 * The private key settings the server is known to hold: chains/base/core/src/boot.ts's list, the BNB server's relayer
 * and deployer keys, and the two version 3 approver keys. Used for naming only: the checks below compare every setting
 * whose value reads as a key, listed here or not.
 */
export const HELD_KEY_SETTINGS = [
  'SEPOLIA_APPROVER_KEY',
  'SEPOLIA_RELAYER_KEY',
  'IDENTITY_HASH_KEY',
  'BASE_MAINNET_APPROVER_KEY',
  'BASE_MAINNET_RELAYER_KEY',
  'RELAYER_PRIVATE_KEY',
  'DEPLOYER_PRIVATE_KEY',
  'BASE_VAULT_APPROVER_KEY',
  'BNB_VAULT_APPROVER_KEY',
] as const

/** Each chain read gives up after this long and counts as failed, as boot.ts's checks do. */
export const APPROVER_CHECK_TIMEOUT_MS = 10_000

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const STRICT_KEY = /^0x[0-9a-fA-F]{64}$/
const LOOSE_KEY = /^(?:0x)?[0-9a-fA-F]{64}$/

// One parser for every key compared, so two settings holding one key in different letter cases, with or without
// 0x, still compare equal: they become the same account. Undefined for anything that is not a usable key.
function accountOf(value: unknown): PrivateKeyAccount | undefined {
  if (typeof value !== 'string' || !LOOSE_KEY.test(value)) return undefined
  const hex = `0x${value.slice(-64).toLowerCase()}` as const
  const scalar = BigInt(hex)
  if (scalar === 0n || scalar >= SECP256K1_N) return undefined
  try {
    return privateKeyToAccount(hex)
  } catch {
    return undefined
  }
}

/**
 * The account of a key setting written strictly, 0x and 64 hex, that is a usable secp256k1 key, through the one parser
 * every key comparison here uses. Undefined for anything else, so a loader names the setting and never the value.
 */
export function strictKeyAccount(value: unknown): PrivateKeyAccount | undefined {
  return typeof value === 'string' && STRICT_KEY.test(value) ? accountOf(value) : undefined
}

/** The vault, the record and the approver account for one chain's version 3 vault. */
export type VaultApprover = Readonly<{
  chain: EscrowChain
  chainId: number
  vault: Address
  account: PrivateKeyAccount
}>

/**
 * The approver key of `chain`'s version 3 vault, held to its own setting and the deploy record, with no request:
 * the key is 0x plus 64 hex and a usable secp256k1 key, the *_VAULT_APPROVER setting is an address (lowercase or
 * correctly checksummed), the key's address is that address, and that address is the record's approver. Answers
 * the problems instead when any of this fails.
 */
export function loadVaultApprover(
  chain: EscrowChain,
  env: Record<string, string | undefined> = process.env,
  record: BaseEscrowRecord | BnbEscrowRecord = CHAINS[chain].record(),
): Readonly<{ ok: true; approver: VaultApprover }> | Readonly<{ ok: false; problems: readonly string[] }> {
  const settings = CHAINS[chain]
  const problems: string[] = []
  const rawKey = env[settings.key]
  const account = strictKeyAccount(rawKey)
  if (account === undefined) problems.push(`${settings.key} is ${rawKey === undefined || rawKey === '' ? 'missing' : 'malformed'}.`)
  const rawAddress = env[settings.address]
  const named = parseAddress(rawAddress)
  if (named === null) problems.push(`${settings.address} is ${rawAddress === undefined || rawAddress === '' ? 'missing' : 'malformed'}.`)
  if (record.chainId !== settings.chainId) problems.push(`${record.file} is not a record for chain ${settings.chainId}.`)
  if (account !== undefined && named !== null && !isAddressEqual(account.address, named)) {
    problems.push(`${settings.key} is not the key of the address ${settings.address} names.`)
  }
  if (named !== null && !isAddressEqual(named, record.approver)) problems.push(`${settings.address} is not the approver ${record.file} names.`)
  if (problems.length > 0 || account === undefined) return { ok: false, problems }
  return { ok: true, approver: Object.freeze({ chain, chainId: settings.chainId, vault: record.address, account }) }
}

const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

// A setting's name as a problem may print it: a known key setting, or any plain name. A name that is not plain is
// replaced by fixed text, so nothing odd from the environment reaches a log.
function nameOf(name: string): string {
  return (HELD_KEY_SETTINGS as readonly string[]).includes(name) || PLAIN_NAME.test(name) ? name : 'a setting with an unusual name'
}

/**
 * Every key the server holds: each setting in `env` whose value reads as a 32-byte private key (0x and 64 hex, or 64
 * hex, in any letter case, and a usable secp256k1 key), with the address it controls. Covers every setting by value,
 * not a list of names. Not covered: a key written in any other form (a seed phrase, a keystore file, base64), which
 * no loader here reads as a key either.
 */
function heldKeys(env: Record<string, string | undefined>): ReadonlyArray<Readonly<{ name: string; address: Address }>> {
  return Object.entries(env).flatMap(([name, value]) => {
    const account = accountOf(value)
    return account === undefined ? [] : [{ name, address: account.address }]
  })
}

/**
 * The settings other than `own` that hold the same key as `own`, found among every key the server holds (heldKeys)
 * and compared by the address each key controls, so no key is ever printed or compared as text. Answers their names
 * (nameOf). Empty when `own` is unset or not a usable key; its own loader refuses it.
 */
export function sameKeyAs(own: (typeof HELD_KEY_SETTINGS)[number], env: Record<string, string | undefined>): readonly string[] {
  const mine = accountOf(env[own])
  if (mine === undefined) return []
  return heldKeys(env)
    .filter((held) => held.name !== own && held.address === mine.address)
    .map((held) => nameOf(held.name))
}

/** The addresses of every key the server holds (heldKeys), for the owner check. */
function heldAddresses(env: Record<string, string | undefined>): readonly Address[] {
  return heldKeys(env).map((held) => held.address)
}

/** The chain reads the boot check makes, through the chain's own vault reader at the latest block. */
export type VaultRoleReader = Readonly<{
  chainId: () => Promise<number>
  approver: (vault: Address) => Promise<unknown>
  owner: (vault: Address) => Promise<unknown>
}>

/** `work`, failing after APPROVER_CHECK_TIMEOUT_MS, as every start-up read does. */
export async function withTimeout<T>(work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The check ran past its time limit.')), APPROVER_CHECK_TIMEOUT_MS)
  })
  try {
    return await Promise.race([Promise.resolve().then(work), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The boot check for `chain`'s escrow routes (ruling 23, V3-C67, V3-C81). Everything loadVaultApprover checks, then:
 * the approver key differs from every other key the server holds; the reader's RPC reports the chain's id; the
 * vault's approver() at the latest block is the approver key's address; the vault's owner() is none of the keys the
 * server holds. Every problem is collected, so one run names them all. Each read fails after
 * APPROVER_CHECK_TIMEOUT_MS. Not covered: whether the owner is the wallet meant to own the vault, which the server
 * cannot know, and the store answering, which the services build covers.
 */
export async function checkVaultApprover(
  chain: EscrowChain,
  reader: VaultRoleReader,
  env: Record<string, string | undefined> = process.env,
  record: BaseEscrowRecord | BnbEscrowRecord = CHAINS[chain].record(),
): Promise<Readonly<{ ok: true; approver: VaultApprover }> | Readonly<{ ok: false; problems: readonly string[] }>> {
  const settings = CHAINS[chain]
  const loaded = loadVaultApprover(chain, env, record)
  const problems: string[] = loaded.ok ? [] : [...loaded.problems]
  for (const other of sameKeyAs(settings.key, env)) problems.push(`${settings.key} and ${other} must be different keys.`)

  try {
    const reported = await withTimeout(() => reader.chainId())
    if (reported !== settings.chainId) problems.push(`The ${settings.label} RPC the escrow routes read is not on chain ${settings.chainId}.`)
    else {
      const [approver, owner] = await withTimeout(() => Promise.all([reader.approver(record.address), reader.owner(record.address)]))
      const onChain = parseAddress(approver)
      const ownerAddress = parseAddress(owner)
      if (onChain === null || ownerAddress === null) problems.push(`The ${settings.label} vault did not answer approver and owner with addresses.`)
      else {
        if (!loaded.ok || !isAddressEqual(onChain, loaded.approver.account.address)) {
          problems.push(`The ${settings.label} vault's approver() is not the key in ${settings.key}.`)
        }
        if (heldAddresses(env).some((held) => isAddressEqual(held, ownerAddress))) {
          problems.push(`The ${settings.label} vault's owner is a key this server holds.`)
        }
      }
    }
  } catch {
    problems.push(`The ${settings.label} RPC the escrow routes read did not answer for its chain id and the vault.`)
  }

  if (problems.length > 0 || !loaded.ok) return { ok: false, problems }
  return { ok: true, approver: loaded.approver }
}
