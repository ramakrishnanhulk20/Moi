// Proves who-is-asking: (a) bad sign-in tokens are refused before any signature is checked; (b) our Privy app's
// real signing keys load from Privy, and well formed tokens signed by nobody are refused 'invalid_token' against
// them; (c) an outside wallet's proof works once and is refused on reuse, for a wrong signer and for another
// person; (d) the country rule.
// Not covered: a real token from a real sign-in. That needs a person in a browser, and it is what settles the
// two things Privy's docs leave open: how long an identity token lives, and the exact fields of its email and
// Google entries.
// It reads NEXT_PUBLIC_PRIVY_APP_ID, IDENTITY_HASH_KEY, the Upstash pair and BASE_SEPOLIA_RPC from the project
// .env, in memory only. It prints results and reasons, never a key, a token or an email.
// Run: npm run prove:identity
import { randomBytes } from 'node:crypto'
import { toHex, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { z } from 'zod'
import { assertChainId, makePublicClient } from '../src/chain.ts'
import { countryDecision, readPlatformCountry, type CountryDecision } from '../src/country.ts'
import { loadSepoliaDeployment } from '../src/deployment.ts'
import { loadIdentityEnv, loadStoreEnv, type IdentityEnv } from '../src/env.ts'
import { checkSignIn, makePrivyVerifier, type SignInResult, type SignInVerifier } from '../src/identity.ts'
import { loadPrivyKeys } from '../src/privy.ts'
import { makeStore, type Store, type StoreRedis } from '../src/store.ts'
import { checkWalletProof, issueWalletChallenge, type WalletProofTypedData } from '../src/walletProof.ts'
import { readProjectEnv } from './project-env.ts'

const SEPOLIA = 84532
const PROOF_GIFT_ID = 1n
const PROOF_STORE_PREFIX = 'moi:prove-identity:'

let failures = 0
function check(ok: boolean, what: string): void {
  if (!ok) {
    failures += 1
    console.log(`  FAIL: ${what}`)
  }
}

function describeSignIn(result: SignInResult): string {
  return result.kind === 'ok' ? `ok (${result.provider}, ${result.wallets.length} wallet(s))` : `refuse ${result.reason}`
}

function describeCountry(decision: CountryDecision): string {
  return decision.allowed ? 'allowed' : `refused ${decision.reason}`
}

// Shaped exactly like a Privy identity token for our app, with every claim right, but signed by nobody.
function unsignedIdentityToken(appId: string, kid?: string): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const issuedAt = Math.floor(Date.now() / 1_000)
  const claims = { iss: 'privy.io', aud: appId, sub: 'did:privy:proveidentity', iat: issuedAt, exp: issuedAt + 900, linked_accounts: '[]' }
  return [part({ alg: 'ES256', typ: 'JWT', ...(kid === undefined ? {} : { kid }) }), part(claims), randomBytes(64).toString('base64url')].join('.')
}

// Stands in for Upstash when its settings are missing: strings with a TTL, and the one take script.
class MemoryRedis {
  private readonly strings = new Map<string, { value: string; expiresAt: number }>()

  async set(key: string, value: string, opts: { nx?: boolean; ex: number }): Promise<'OK' | null> {
    if (opts.nx === true && this.read(key) !== null) return null
    this.strings.set(key, { value, expiresAt: Date.now() + opts.ex * 1_000 })
    return 'OK'
  }

  async get(key: string): Promise<string | null> {
    return this.read(key)
  }

  async eval(script: string, keys: string[]): Promise<string | null> {
    if (!script.includes("redis.call('GETDEL', KEYS[1])")) throw new Error('unexpected script')
    const key = keys[0] ?? ''
    const value = this.read(key)
    this.strings.delete(key)
    return value
  }

  async evalsha(): Promise<never> {
    throw new Error('NOSCRIPT')
  }

  private read(key: string): string | null {
    const entry = this.strings.get(key)
    if (entry === undefined || entry.expiresAt <= Date.now()) return null
    return entry.value
  }
}

async function partA(): Promise<void> {
  console.log('(a) bad tokens are refused before any signature is checked')
  let calls = 0
  const untouchable: SignInVerifier = {
    verifyIdentityToken: async () => {
      calls += 1
      throw new Error('this stand-in must never be called')
    },
  }
  const deps = { privy: untouchable, identityHashKey: toHex(randomBytes(32)) }
  const cases: Array<[string, string, string]> = [
    ['an empty token', '', 'no_token'],
    ['a token of 4,097 characters', 'a'.repeat(4_097), 'invalid_token'],
    ['a token with a space, a slash and a quote', 'abc def/ghi"', 'invalid_token'],
  ]
  for (const [label, token, expected] of cases) {
    const result = await checkSignIn(deps, token)
    console.log(`  ${label}: ${describeSignIn(result)}`)
    check(result.kind === 'refuse' && result.reason === expected, `${label} is refused ${expected}`)
  }
  console.log(`  calls that reached the verifier stand-in: ${calls}`)
  check(calls === 0, 'no bad token reaches the signature check')
}

async function partB(env: IdentityEnv): Promise<void> {
  console.log("(b) our Privy app's real keys, and tokens signed by nobody")
  const appId = env.NEXT_PUBLIC_PRIVY_APP_ID
  try {
    await loadPrivyKeys({ appId })
    console.log('  our app id: Privy served its signing keys (one request, nothing printed from it)')
  } catch (error) {
    console.log(`  our app id: ${(error as Error).message}`)
    check(false, "Privy serves our app's signing keys")
    return
  }

  const privy = makePrivyVerifier(env)
  const forged: Array<[string, string]> = [
    ['a token with every claim right, signed by nobody', unsignedIdentityToken(appId)],
    ['the same, naming a key Privy does not have', unsignedIdentityToken(appId, 'prove-identity')],
  ]
  for (const [label, token] of forged) {
    const result = await checkSignIn({ privy, identityHashKey: env.IDENTITY_HASH_KEY }, token)
    console.log(`  ${label} (${token.length} characters): ${describeSignIn(result)}`)
    check(result.kind === 'refuse' && result.reason === 'invalid_token', `${label} is refused 'invalid_token'`)
  }
}

function proofStore(source: Record<string, string | undefined>): { store: Store; label: string } {
  try {
    return { store: makeStore(loadStoreEnv(source), { prefix: PROOF_STORE_PREFIX }), label: `Upstash, keys under ${PROOF_STORE_PREFIX}` }
  } catch (error) {
    const store: Store = { redis: new MemoryRedis() as unknown as StoreRedis, prefix: PROOF_STORE_PREFIX }
    return { store, label: `an in-memory stand-in, because ${(error as Error).message}` }
  }
}

async function partC(source: Record<string, string | undefined>): Promise<void> {
  console.log('(c) an outside wallet proves it is the signed-in person\'s own, once')
  const rpc = z.url({ protocol: /^https$/ }).safeParse(source.BASE_SEPOLIA_RPC)
  if (!rpc.success) throw new Error('Environment variable missing or malformed: BASE_SEPOLIA_RPC.')
  const client = makePublicClient('base-sepolia', rpc.data)
  await assertChainId(client, SEPOLIA)
  const { vault } = loadSepoliaDeployment()
  const { store, label } = proofStore(source)
  console.log(`  store: ${label}`)
  console.log('  chain: Base Sepolia, signatures checked by viem verifyTypedData against the live RPC')

  const wallet = privateKeyToAccount(generatePrivateKey())
  const otherKey = privateKeyToAccount(generatePrivateKey())
  const person = toHex(randomBytes(32))
  const someoneElse = toHex(randomBytes(32))
  const chainNow = (await client.getBlock({ blockTag: 'latest' })).timestamp
  console.log(`  fresh in-memory wallet ${wallet.address}, vault ${vault}, gift ${PROOF_GIFT_ID}, chain time ${chainNow}`)

  const issue = async (): Promise<WalletProofTypedData> => {
    const typed = await issueWalletChallenge(store, { chainId: SEPOLIA, vault, giftId: PROOF_GIFT_ID, wallet: wallet.address, identityHash: person }, chainNow)
    if (typed === 'store_unavailable') throw new Error('The store did not take the challenge.')
    return typed
  }
  const answer = (typed: WalletProofTypedData, signature: Hex, identityHash: Hex) => ({
    chainId: SEPOLIA,
    vault,
    giftId: PROOF_GIFT_ID,
    wallet: wallet.address,
    identityHash,
    nonce: typed.message.nonce,
    expiresAt: typed.message.expiresAt,
    signature,
  })

  const first = await issue()
  console.log(`  challenge issued, expires at chain time ${first.message.expiresAt}`)
  const signed = answer(first, await wallet.signTypedData(first), person)
  const once = await checkWalletProof({ store, client }, signed, chainNow)
  console.log(`  the wallet's own signature: ${once}`)
  check(once === 'ok', "the wallet's own signature is 'ok'")
  const twice = await checkWalletProof({ store, client }, signed, chainNow)
  console.log(`  the same answer again: ${twice}`)
  check(twice === 'unknown_or_used', "a reused answer is 'unknown_or_used'")

  const second = await issue()
  const wrongSigner = await checkWalletProof({ store, client }, answer(second, await otherKey.signTypedData(second), person), chainNow)
  console.log(`  signed by a different key: ${wrongSigner}`)
  check(wrongSigner === 'bad_signature', "a wrong signer is 'bad_signature'")

  const third = await issue()
  const otherPerson = await checkWalletProof({ store, client }, answer(third, await wallet.signTypedData(third), someoneElse), chainNow)
  console.log(`  answered for another signed-in person: ${otherPerson}`)
  check(otherPerson === 'wrong_identity', "another identity is 'wrong_identity'")
}

function partD(): void {
  console.log('(d) the country rule, from the platform headers')
  const cases: Array<[string, Record<string, string>, string]> = [
    ['US', { 'x-vercel-ip-country': 'US' }, 'refused blocked_country'],
    ['GB', { 'x-vercel-ip-country': 'GB' }, 'refused blocked_country'],
    ['IN', { 'x-vercel-ip-country': 'IN' }, 'allowed'],
    ['no country header', { 'cf-ipcountry': 'IN' }, 'refused no_country'],
    ['UA, region 43 (Crimea)', { 'x-vercel-ip-country': 'UA', 'x-vercel-ip-country-region': '43' }, 'refused blocked_region'],
    ['UA, region 30 (Kyiv)', { 'x-vercel-ip-country': 'UA', 'x-vercel-ip-country-region': '30' }, 'allowed'],
  ]
  for (const [label, headers, expected] of cases) {
    const { country, region } = readPlatformCountry(new Headers(headers))
    const outcome = describeCountry(countryDecision(country, region))
    console.log(`  ${label}: ${outcome}`)
    check(outcome === expected, `${label} is ${expected}`)
  }
}

async function main(): Promise<void> {
  const source = readProjectEnv()
  await partA()

  let identityEnv: IdentityEnv | undefined
  let bMissing = ''
  try {
    identityEnv = loadIdentityEnv(source)
  } catch (error) {
    bMissing = (error as Error).message
  }
  if (identityEnv === undefined) {
    console.log("(b) our Privy app's real keys, and tokens signed by nobody")
    console.log(`  NOT RUN: ${bMissing}`)
  } else {
    await partB(identityEnv)
  }

  await partC(source)
  partD()

  if (failures > 0) {
    console.log(`\nprove-identity: ${failures} check(s) failed.`)
    process.exitCode = 1
    return
  }
  console.log(
    identityEnv === undefined
      ? '\nprove-identity: every check that ran passed; (b), the live Privy check, did NOT run.'
      : "\nprove-identity: every check passed, (b) against Privy's live keys.",
  )
}

main().catch((error: unknown) => {
  const short = error instanceof Error ? (error as { shortMessage?: string }).shortMessage : undefined
  console.error(`prove-identity: ${short ?? (error instanceof Error ? error.message : String(error))}`)
  process.exitCode = 1
})
