// Proves the claim gate end to end on Base Sepolia: every request goes through handleClaimRequest with the real
// Upstash store (keys under a test prefix, all deleted at the end), real Base Sepolia and Base mainnet reads,
// our real approver and our real relayer. Only the sign-in is a stand-in: a verifier double that answers with
// fixed accounts whose embedded wallets are keys this script holds. A real sign-in is proven in the browser at
// the frontend. Cases l to o show junk requests spending none of a drop's ceiling, one mailbox
// getting one slot, a full drop refusing a third approval, and a person who moves wallets after an approval
// lapsed; case p shows lapsed approvals costing their people a cooldown while the drop's slots go to the next
// person; case q shows a relay refused before any send, by a busy relayer lock in the test prefix after its
// 10-second wait, giving its slot straight back; case r sends two relayed claims at once and shows both go
// out, the second while the first waits for its receipt and without 'relayer_unsettled'. It reads SEPOLIA_DEPLOYER_KEY, SEPOLIA_APPROVER_KEY, SEPOLIA_RELAYER_KEY and the
// store and identity settings from the project .env, in memory only, and prints addresses, hashes and
// codes, never a key or token. Run: npm run prove:gate
import { randomBytes } from 'node:crypto'
import { Redis } from '@upstash/redis'
import {
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  http,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  zeroAddress,
  type Address,
  type Hash,
  type Hex,
  type TransactionReceipt,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { estimateContractL1Fee, estimateOperatorFee } from 'viem/op-stack'
import { z } from 'zod'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import { BASE_MAINNET_CHAIN_ID } from '../src/aero.ts'
import { bootCheck } from '../src/boot.ts'
import { assertChainId, chainFor, makePublicClient } from '../src/chain.ts'
import { DECLARATION_V1_HASH, declarationHash } from '../src/declaration.ts'
import { loadSepoliaDeployment } from '../src/deployment.ts'
import { moiDomain, moiTypes } from '../src/eip712.ts'
import { loadEnv, loadIdentityEnv, loadMainnetReadEnv, loadStoreEnv, type StoreEnv } from '../src/env.ts'
import { handleClaimRequest, type GateDeps, type GateLogLine, type GateResult } from '../src/gate.ts'
import { BASE_SEPOLIA_CHAIN_ID } from '../src/gateTokens.ts'
import { identityHash, type SignInVerifier } from '../src/identity.ts'
import { PrivyTokenError } from '../src/privy.ts'
import { makeLimiters } from '../src/ratelimit.ts'
import { makeRelayerWalletClient, RELAYER_PRIORITY_FEE_WEI, relayerLimits, type RelayerLogLine } from '../src/relayer.ts'
import { makeStore, type Store } from '../src/store.ts'
import { recordReview } from '../src/tokenWatch.ts'
import { giftValue, PERSONAL_GIFT_CAP_USD8, SPONSOR_GAS_FLOOR_USD8 } from '../src/value.ts'
import { cachedGiftValue } from '../src/valueCache.ts'
import { GiftState, readApprover, readGift } from '../src/vault.ts'
import { handleWalletChallengeRequest, type WalletChallengeLogLine } from '../src/walletChallenge.ts'
import { readProjectEnv } from './project-env.ts'

const SEPOLIA = BASE_SEPOLIA_CHAIN_ID
const EXPLORER = 'https://base-sepolia.blockscout.com/tx/'
const CENT_GIFT = 1_000_000n
const ONE_TOKEN = 100_000_000n
const GIFT_LIFETIME_SECONDS = 7_200n
const SPEND_CAP_WEI = 4_000_000_000_000_000n
const RECEIPT_TIMEOUT_MS = 120_000
// A documentation address (RFC 5737), standing in for the address the hosting platform reports.
const CLIENT_IP = '192.0.2.10'
const IN = new Headers({ 'x-vercel-ip-country': 'IN' })
const US = new Headers({ 'x-vercel-ip-country': 'US' })

let failures = 0
function check(ok: boolean, what: string): void {
  console.log(`  ${ok ? 'ok' : 'FAIL'}: ${what}`)
  if (!ok) failures += 1
}

const moistc = (raw: bigint) => `${raw} raw (${formatUnits(raw, 8)} MOISTc)`
const usd = (usd8: bigint) => `$${formatUnits(usd8, 8)}`
const feeOf = (r: TransactionReceipt) => r.gasUsed * r.effectiveGasPrice + ((r as { l1Fee?: bigint | null }).l1Fee ?? 0n)
const describe = (r: GateResult) =>
  r.kind === 'refused'
    ? `refused '${r.code}'`
    : r.kind === 'approved'
      ? `approved, deadline ${r.deadline}, approval hash ${keccak256(r.approval)}`
      : `relayed ${EXPLORER}${r.hash} in block ${r.blockNumber}, amount ${r.amount}`

// The approval entry exactly as store.ts writes it, read back as a check rather than trusted.
const recordEntry = z.strictObject({
  deadline: z.string().regex(/^[0-9]+$/),
  path: z.enum(['relayer', 'wallet']),
  approvalHash: z.string().regex(/^0x[0-9a-f]{64}$/),
  declarationHash: z.string().regex(/^0x[0-9a-f]{64}$/),
  country: z.string().regex(/^[A-Z]{2}$/),
  at: z.string().regex(/^[0-9]+$/),
})

// With raw replies the client hands HGETALL back as Redis sends it, a flat list of field and value.
async function approvalEntries(admin: Redis, key: string) {
  const flat = z.array(z.string()).parse(await admin.hgetall(key))
  return flat.filter((_, index) => index % 2 === 1).map((raw) => recordEntry.parse(JSON.parse(raw)))
}

type Counter = { calls: number }

// Counts every method call made through the object, so a case can show which services it never reached.
function counted<T extends object>(target: T, counter: Counter): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value: unknown = Reflect.get(object, property, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        counter.calls += 1
        return (value as (...a: unknown[]) => unknown).apply(object, args)
      }
    },
  })
}

function adminRedis(env: StoreEnv): Redis {
  return new Redis({
    url: env.UPSTASH_REDIS_REST_URL,
    token: env.UPSTASH_REDIS_REST_TOKEN,
    automaticDeserialization: false,
    enableAutoPipelining: false,
    signal: () => AbortSignal.timeout(10_000),
  })
}

// Only this script lists and deletes keys, so SCAN and DEL go through their own client.
async function sweep(admin: Redis, prefix: string): Promise<{ deleted: number; left: number }> {
  const scanAll = async (): Promise<string[]> => {
    const found: string[] = []
    let cursor = '0'
    for (let page = 0; page < 1_000; page += 1) {
      const [next, keys] = (await admin.scan(cursor, { match: `${prefix}*`, count: 1_000 })) as [string | number, string[]]
      found.push(...keys)
      cursor = String(next)
      if (cursor === '0') return found
    }
    throw new Error('The scan did not finish in 1,000 pages.')
  }
  const keys = await scanAll()
  for (let i = 0; i < keys.length; i += 100) await admin.del(...keys.slice(i, i + 100))
  return { deleted: keys.length, left: (await scanAll()).length }
}

async function main(): Promise<void> {
  console.log('sign-in: stand-in')
  console.log('Moi claim gate on Base Sepolia: one entry point, every check, the record before the approval leaves')

  const source = readProjectEnv()
  const env = loadEnv(source)
  const mainnetEnv = loadMainnetReadEnv(source)
  const storeEnv = loadStoreEnv(source)
  const identityEnv = loadIdentityEnv(source)
  const deployerKey = z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .safeParse(source.SEPOLIA_DEPLOYER_KEY)
  if (!deployerKey.success) throw new Error('Environment variable missing or malformed: SEPOLIA_DEPLOYER_KEY.')

  const { vault, moistc: token, deployBlock } = loadSepoliaDeployment()
  const sepolia = makePublicClient('base-sepolia', env.BASE_SEPOLIA_RPC)
  const mainnet = makePublicClient('base', mainnetEnv.BASE_MAINNET_RPC)
  await Promise.all([assertChainId(sepolia, SEPOLIA), assertChainId(mainnet, BASE_MAINNET_CHAIN_ID)])
  const domain = moiDomain(SEPOLIA, vault)
  const deployer = privateKeyToAccount(deployerKey.data as Hex)
  const deployerWallet = createWalletClient({
    account: deployer,
    chain: chainFor['base-sepolia'],
    transport: http(env.BASE_SEPOLIA_RPC, { timeout: 10_000 }),
  })
  const approverAccount = privateKeyToAccount(env.SEPOLIA_APPROVER_KEY)
  const relayerWallet = makeRelayerWalletClient('base-sepolia', env.BASE_SEPOLIA_RPC, env.SEPOLIA_RELAYER_KEY)
  const relayer = relayerWallet.account.address

  const runId = randomBytes(6).toString('hex')
  const prefix = `moi:test:gate-${runId}:`
  const admin = adminRedis(storeEnv)
  const counters = { privy: { calls: 0 }, chain: { calls: 0 }, mainnet: { calls: 0 }, store: { calls: 0 } }
  const rawStore = makeStore(storeEnv, { prefix })
  const store: Store = { redis: counted(rawStore.redis, counters.store), prefix }

  const walletOne = privateKeyToAccount(generatePrivateKey())
  const walletTwo = privateKeyToAccount(generatePrivateKey())
  const walletThree = privateKeyToAccount(generatePrivateKey())
  // The second half of the run (cases l to r) uses people of its own, so the first half's counts never touch it.
  const [walletFour, walletFourB, walletFive, walletSix, walletSeven, walletJunk, walletEight, walletNine, walletTen, walletEleven] =
    Array.from({ length: 10 }, () => privateKeyToAccount(generatePrivateKey()).address) as [
      Address,
      Address,
      Address,
      Address,
      Address,
      Address,
      Address,
      Address,
      Address,
      Address,
    ]
  // Every stand-in has a mailbox of its own, except five, whose address is four's spelled another way. Identity
  // three's stand-in sign-in also lists MOISTc's own address, so the chain, not the sign-in check, is what
  // refuses that recipient in case k. Each token is shaped like an identity token, a compact JWT, and signed
  // by nobody, so it passes the gate's local shape check and only this double knows it.
  const mailboxOf = (name: string) => `stand-in-${runId}-${name}@example.com`
  const userIdOf = (name: string) => `did:privy:standin${runId}${name}`
  const jwtPart = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const standInToken = (name: string) =>
    [
      jwtPart({ alg: 'ES256', typ: 'JWT', kid: 'stand-in' }),
      jwtPart({ sub: userIdOf(name), jti: randomBytes(16).toString('hex') }),
      randomBytes(64).toString('base64url'),
    ].join('.')
  const standIn = (name: string, wallets: Address[], email = mailboxOf(name)) =>
    [standInToken(name), { userId: userIdOf(name), email, wallets }] as const
  const users = new Map<string, { userId: string; email: string; wallets: Address[] }>([
    standIn('one', [walletOne.address]),
    standIn('two', [walletTwo.address]),
    standIn('three', [token, walletThree.address]),
    standIn('four', [walletFour, walletFourB]),
    standIn('five', [walletFive], `Stand-In-${runId}-Four+second@EXAMPLE.com`),
    standIn('six', [walletSix]),
    standIn('seven', [walletSeven]),
    standIn('junk', [walletJunk]),
    standIn('eight', [walletEight]),
    standIn('nine', [walletNine]),
    standIn('ten', [walletTen]),
    standIn('eleven', [walletEleven]),
  ])
  const [
    tokenOne = '',
    tokenTwo = '',
    tokenThree = '',
    tokenFour = '',
    tokenFive = '',
    tokenSix = '',
    tokenSeven = '',
    tokenJunk = '',
    tokenEight = '',
    tokenNine = '',
    tokenTen = '',
    tokenEleven = '',
  ] = [...users.keys()]
  const privy: SignInVerifier = {
    verifyIdentityToken: async (identityToken) => {
      counters.privy.calls += 1
      const user = users.get(identityToken)
      if (user === undefined) throw new PrivyTokenError('invalid')
      return {
        userId: user.userId,
        issuedAt: Math.floor(Date.now() / 1_000) - 30,
        linkedAccounts: [
          { type: 'email', address: user.email },
          ...user.wallets.map((address) => ({ type: 'wallet', address, chain_type: 'ethereum', wallet_client_type: 'privy' })),
        ],
      }
    },
  }
  const idOf = (name: string) => identityHash(identityEnv.IDENTITY_HASH_KEY, 'email', userIdOf(name))
  const [idOne, idTwo, idThree, idFour, idSix, idSeven, idEight] = ['one', 'two', 'three', 'four', 'six', 'seven', 'eight'].map(idOf) as [
    Hex,
    Hex,
    Hex,
    Hex,
    Hex,
    Hex,
    Hex,
  ]
  const slotKey = (giftId: bigint, identity: Hex) => `${prefix}{g:${SEPOLIA}:${vault.toLowerCase()}:${giftId}}:id:${identity}`

  const chainReads = counted(sepolia, counters.chain)
  const logs: GateLogLine[] = []
  const relayerLogs: RelayerLogLine[] = []
  const deps: GateDeps = {
    networks: {
      [SEPOLIA]: {
        vault,
        deployBlock,
        client: chainReads,
        approverAccount,
        relayer: {
          client: chainReads,
          walletClient: counted(relayerWallet, counters.chain),
          store: makeStore(storeEnv),
          limits: relayerLimits(env),
          log: (line) => {
            relayerLogs.push(line)
            console.log(`  relayer log: ${JSON.stringify(line)}`)
          },
        },
      },
    },
    mainnetClient: counted(mainnet, counters.mainnet),
    store,
    limiters: makeLimiters(store, new Map()),
    privy,
    identityHashKey: identityEnv.IDENTITY_HASH_KEY,
    log: (line) => {
      logs.push(line)
      console.log(`  log: ${JSON.stringify(line)}`)
    },
  }
  const gate = (input: unknown, headers: Headers = IN, clientIp = CLIENT_IP) => handleClaimRequest(deps, input, { headers, clientIp })

  // The deployer wallet has no lock of its own, and another proof may be sending from it, so every deployer
  // send waits until no earlier one of its transactions is still pending.
  async function deployerIdle(): Promise<void> {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const [pending, latest] = await Promise.all([
        sepolia.getTransactionCount({ address: deployer.address, blockTag: 'pending' }),
        sepolia.getTransactionCount({ address: deployer.address, blockTag: 'latest' }),
      ])
      if (pending === latest) return
      console.log(`  the deployer has ${pending - latest} transaction(s) in flight; waiting`)
      await new Promise((resolve) => setTimeout(resolve, 5_000))
    }
    throw new Error('The deployer stayed busy for five minutes; nothing more was sent.')
  }

  const receipts: TransactionReceipt[] = []
  async function waitForBlock(target: bigint): Promise<void> {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if ((await sepolia.getBlockNumber()) >= target) return
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    throw new Error(`The RPC never reached block ${target}.`)
  }
  async function mined(hash: Hash, label: string): Promise<TransactionReceipt> {
    const receipt = await sepolia.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS })
    receipts.push(receipt)
    console.log(`  ${label}: ${EXPLORER}${hash}`)
    if (receipt.status !== 'success') throw new Error(`${label} reverted: ${EXPLORER}${hash}`)
    await waitForBlock(receipt.blockNumber)
    return receipt
  }
  const balanceOf = (account: Address, blockNumber?: bigint) =>
    sepolia.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [account], blockNumber })
  const liabilities = (blockNumber?: bigint) =>
    sepolia.readContract({ address: vault, abi: giftVaultAbi, functionName: 'liabilities', args: [token], blockNumber })
  // What the vault owes in MOISTc on gifts this run did not make, at one block, counted the way the vault counts
  // its liabilities: the unclaimed slots of every open gift. With nextGiftId it tells another sender's gifts,
  // made or settled while this run was going, apart from this run's own.
  async function owedOnOtherGifts(blockNumber: bigint, ours: ReadonlySet<bigint>): Promise<{ owed: bigint; next: bigint }> {
    const next = await sepolia.readContract({ address: vault, abi: giftVaultAbi, functionName: 'nextGiftId', blockNumber })
    let owed = 0n
    for (let first = 1n; first < next; first += 100n) {
      const ids: bigint[] = []
      for (let id = first; id < next && id < first + 100n; id += 1n) ids.push(id)
      const gifts = await sepolia.multicall({
        contracts: ids.map((id) => ({ address: vault, abi: giftVaultAbi, functionName: 'getGift', args: [id] }) as const),
        blockNumber,
        allowFailure: false,
      })
      if (gifts.length !== ids.length) throw new Error('The RPC answered for another number of gifts.')
      gifts.forEach((gift, i) => {
        const id = ids[i] as bigint
        if (ours.has(id) || gift.state !== GiftState.Open || !isAddressEqual(gift.token, token)) return
        owed += BigInt(gift.slots - gift.claimed) * gift.amountPerSlot
      })
    }
    return { owed, next }
  }
  const signClaim = (key: PrivateKeyAccount, giftId: bigint, recipient: Address) =>
    key.signTypedData({ domain, types: moiTypes, primaryType: 'Claim', message: { giftId, recipient } })
  const claimInput = async (
    gift: { giftId: bigint; claimKey: PrivateKeyAccount },
    recipient: Address,
    more: Record<string, unknown> = {},
  ) => ({
    chainId: SEPOLIA,
    giftId: gift.giftId.toString(),
    recipient,
    keySignature: await signClaim(gift.claimKey, gift.giftId, recipient),
    identityToken: tokenOne,
    declarationHash: DECLARATION_V1_HASH,
    path: 'relayer',
    ...more,
  })

  const start = await sepolia.getBlock()
  const [liveApprover, listed, deployerMoistc, deployerEthStart, relayerEthStart, owedStart] = await Promise.all([
    readApprover(sepolia, vault),
    sepolia.readContract({ address: vault, abi: giftVaultAbi, functionName: 'isListed', args: [token] }),
    balanceOf(deployer.address, start.number),
    sepolia.getBalance({ address: deployer.address, blockNumber: start.number }),
    sepolia.getBalance({ address: relayer, blockNumber: start.number }),
    liabilities(start.number),
  ])
  // Gift H is sized from the live stand-in price, 10 percent past the $100 cap, so the over-cap case holds
  // whatever NVDA trades at on the day.
  const oneToken = await giftValue({ chainId: SEPOLIA, mainnetClient: mainnet }, { token, amountPerSlot: ONE_TOKEN, slots: 1 }, 0n)
  if (oneToken.kind !== 'priced') {
    throw new Error(`Preflight failed: the stand-in price is refused (${oneToken.detail}). Nothing was sent.`)
  }
  const overCapGift = (PERSONAL_GIFT_CAP_USD8 * 110n * ONE_TOKEN) / (100n * oneToken.totalUsd8) + 1n
  const plan = [
    { label: 'gift A, personal, 0.01 MOISTc', amountPerSlot: CENT_GIFT, slots: 1 },
    { label: 'drop C, 2 slots of 0.01 MOISTc', amountPerSlot: CENT_GIFT, slots: 2 },
    { label: 'gift G, personal, 0.01 MOISTc', amountPerSlot: CENT_GIFT, slots: 1 },
    { label: `gift H, personal, ${formatUnits(overCapGift, 8)} MOISTc, 10 percent over the cap`, amountPerSlot: overCapGift, slots: 1 },
    { label: 'drop I, 2 slots of 1 raw unit', amountPerSlot: 1n, slots: 2 },
    { label: 'drop D, 2 slots of 0.01 MOISTc', amountPerSlot: CENT_GIFT, slots: 2 },
    { label: 'gift E, personal, 0.01 MOISTc', amountPerSlot: CENT_GIFT, slots: 1 },
    { label: 'gift R1, personal, 0.01 MOISTc', amountPerSlot: CENT_GIFT, slots: 1 },
    { label: 'gift R2, personal, 0.01 MOISTc', amountPerSlot: CENT_GIFT, slots: 1 },
  ]
  const needed = plan.reduce((sum, p) => sum + p.amountPerSlot * BigInt(p.slots), 0n)
  const [overCapValue, centValue] = await Promise.all([
    giftValue({ chainId: SEPOLIA, mainnetClient: mainnet }, { token, amountPerSlot: overCapGift, slots: 1 }, 0n),
    giftValue({ chainId: SEPOLIA, mainnetClient: mainnet }, { token, amountPerSlot: CENT_GIFT, slots: 1 }, 0n),
  ])

  console.log('\nPreflight (nothing is sent unless every line holds)')
  console.log(`  Base Sepolia block ${start.number}, vault ${vault}, MOISTc ${token}, deploy block ${deployBlock}`)
  console.log(`  approver ${approverAccount.address}, relayer ${relayer} (${formatEther(relayerEthStart)} ETH)`)
  console.log(`  deployer ${deployer.address}: ${formatEther(deployerEthStart)} ETH, ${moistc(deployerMoistc)}`)
  console.log(`  store prefix ${prefix}; stand-in wallets ${walletOne.address} (one) and ${walletTwo.address} (two)`)
  if (overCapValue.kind === 'priced' && centValue.kind === 'priced') {
    console.log(
      `  NVDA stand-in price now: 1 MOISTc is ${usd(oneToken.totalUsd8)}; gift H, ${moistc(overCapGift)}, is ${usd(overCapValue.totalUsd8)}; 0.01 MOISTc is ${usd(centValue.totalUsd8)}`,
    )
  }
  const preflight: Array<[boolean, string]> = [
    [isAddressEqual(liveApprover, approverAccount.address), 'the vault approver is our approver key'],
    [listed, 'MOISTc is listed'],
    [deployerMoistc >= needed, `the deployer holds the ${moistc(needed)} the nine gifts need`],
    [deployerEthStart > 0n && relayerEthStart > 0n, 'the deployer and the relayer hold test ETH'],
    [overCapValue.kind === 'priced' && overCapValue.totalUsd8 > PERSONAL_GIFT_CAP_USD8, 'gift H is over $100 now'],
    [centValue.kind === 'priced' && centValue.perSlotUsd8 >= SPONSOR_GAS_FLOOR_USD8, '0.01 MOISTc is worth our gas'],
  ]
  for (const [ok, what] of preflight) {
    if (!ok) throw new Error(`Preflight failed: ${what}. Nothing was sent.`)
  }
  // C46: the approver refuses a token with no reviewed snapshot, and this run's store is a fresh test prefix.
  const review = await recordReview({ client: sepolia, chainId: SEPOLIA, vault, store }, token, start.number)
  if (review.kind !== 'recorded') throw new Error(`Preflight failed: MOISTc was not reviewed (${review.kind}). Nothing was sent.`)
  console.log(`  MOISTc reviewed for the token watch under ${prefix} at block ${start.number}`)

  type MadeGift = { giftId: bigint; claimKey: PrivateKeyAccount; slots: number; label: string }
  const made: MadeGift[] = []
  let fundedWei = 0n
  let walletLeftWei = 0n
  try {
    console.log('\nThe nine gifts, funded by the deployer')
    const approveCall = await sepolia.simulateContract({
      address: token,
      abi: erc20Abi,
      functionName: 'approve',
      args: [vault, needed],
      account: deployer,
    })
    await deployerIdle()
    await mined(await deployerWallet.writeContract(approveCall.request), `approve the vault for ${moistc(needed)}`)
    for (const p of plan) {
      const claimKey = privateKeyToAccount(generatePrivateKey())
      const opensAt = (await sepolia.getBlock()).timestamp
      const keyProof = await claimKey.signTypedData({
        domain,
        types: moiTypes,
        primaryType: 'KeyProof',
        message: { sender: deployer.address },
      })
      const call = await sepolia.simulateContract({
        address: vault,
        abi: giftVaultAbi,
        functionName: 'createGift',
        args: [
          {
            token,
            amountPerSlot: p.amountPerSlot,
            slots: p.slots,
            claimKey: claimKey.address,
            opensAt,
            expiry: opensAt + GIFT_LIFETIME_SECONDS,
            gateToken: zeroAddress,
            gateMin: 0n,
            sealedNote: '0x',
          },
          keyProof,
        ],
        account: deployer,
      })
      await deployerIdle()
      const receipt = await mined(await deployerWallet.writeContract(call.request), `createGift ${p.label}`)
      const created = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftCreated', logs: receipt.logs }).find(
        (l) => isAddressEqual(l.address, vault) && isAddressEqual(l.args.claimKey, claimKey.address),
      )
      if (created === undefined) throw new Error(`createGift ${p.label} emitted no GiftCreated from the vault.`)
      made.push({ giftId: created.args.giftId, claimKey, slots: p.slots, label: p.label })
      console.log(`    gift id ${created.args.giftId}`)
    }
    const [giftA, giftC, giftG, giftH, giftI, giftD, giftE, giftR1, giftR2] = made as [
      MadeGift,
      MadeGift,
      MadeGift,
      MadeGift,
      MadeGift,
      MadeGift,
      MadeGift,
      MadeGift,
      MadeGift,
    ]

    console.log(`\na. Relayer path, gift A ${giftA.giftId}, to stand-in wallet one`)
    const inputA = await claimInput(giftA, walletOne.address)
    const askedAt = (await sepolia.getBlock()).timestamp
    const a = await gate(inputA)
    console.log(`  ${describe(a)}`)
    check(a.kind === 'relayed', "result is 'relayed'")
    if (a.kind === 'relayed') {
      await waitForBlock(a.blockNumber)
      const receipt = await sepolia.getTransactionReceipt({ hash: a.hash })
      receipts.push(receipt)
      const claimBlock = await sepolia.getBlock({ blockNumber: receipt.blockNumber })
      const event = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftClaimed', logs: receipt.logs }).find((l) =>
        isAddressEqual(l.address, vault),
      )
      console.log(
        `  GiftClaimed: gift ${event?.args.giftId}, recipient ${event?.args.recipient}, submitter ${event?.args.submitter}, amount ${event?.args.amount}`,
      )
      check(
        event !== undefined &&
          event.args.giftId === giftA.giftId &&
          isAddressEqual(event.args.recipient, walletOne.address) &&
          isAddressEqual(event.args.submitter, relayer) &&
          event.args.amount === CENT_GIFT,
        'the vault emitted GiftClaimed for gift A, wallet one, submitted by the relayer, 0.01 MOISTc',
      )
      const entries = await approvalEntries(admin, `${prefix}{g:${SEPOLIA}:${vault.toLowerCase()}:${giftA.giftId}}:ap:${idOne}`)
      console.log(`  store record for identity one on gift A: ${JSON.stringify(entries)}`)
      const [entry] = entries
      check(entries.length === 1, 'the store holds exactly one approval for identity one on gift A')
      check(
        entry !== undefined &&
          entry.path === 'relayer' &&
          entry.country === 'IN' &&
          entry.declarationHash === DECLARATION_V1_HASH,
        "the record shows path 'relayer', country IN and the declaration hash",
      )
      check(
        entry !== undefined &&
          BigInt(entry.deadline) - BigInt(entry.at) === 300n &&
          BigInt(entry.at) >= askedAt &&
          BigInt(entry.at) <= claimBlock.timestamp,
        `the record's time is chain time: ${entry?.at}, between the request (${askedAt}) and the claim block (${claimBlock.timestamp})`,
      )
      const status = await admin.hget(slotKey(giftA.giftId, idOne), 'status')
      console.log(`  slot status in the store right after the relay: ${String(status)}`)
      check(status === 'claimed', "the slot is marked 'claimed' at once, as the chain shows")
    }

    console.log('\nb. The same request again')
    const b = await gate(inputA)
    console.log(`  ${describe(b)}`)
    check(b.kind === 'refused' && b.code === 'slot_taken', "refused 'slot_taken': the slot is claimed")

    console.log(`\nc. Drop C ${giftC.giftId}: identity one takes wallet one, then identity two proves wallet one too`)
    const c1 = await gate(await claimInput(giftC, walletOne.address, { path: 'wallet' }))
    console.log(`  identity one, wallet path: ${describe(c1)}`)
    check(c1.kind === 'approved', "identity one is 'approved'")
    // The challenge comes through the same handler a route will call, with identity two's stand-in sign-in.
    const challengeLogs: WalletChallengeLogLine[] = []
    const challengeDeps = { ...deps, log: (line: WalletChallengeLogLine) => void challengeLogs.push(line) }
    const challengeInput = { chainId: SEPOLIA, giftId: giftC.giftId.toString(), wallet: walletOne.address, identityToken: tokenTwo }
    const asked = await handleWalletChallengeRequest(challengeDeps, challengeInput, { headers: IN, clientIp: CLIENT_IP })
    if (asked.kind !== 'challenge') throw new Error(`The wallet challenge was refused: ${asked.code}`)
    const challenge = asked.typedData
    console.log(`  wallet challenge for identity two: issued, good until chain time ${challenge.message.expiresAt}`)
    check(challengeLogs.length === 1 && challengeLogs[0]?.event === 'wallet_challenge_issued', 'the challenge was logged once, as issued')
    check(!JSON.stringify(challengeLogs).includes(challenge.message.nonce.slice(2)), 'the log does not hold the nonce')
    const ownWallet = await handleWalletChallengeRequest(
      challengeDeps,
      { ...challengeInput, wallet: walletTwo.address },
      { headers: IN, clientIp: CLIENT_IP },
    )
    check(ownWallet.kind === 'refused' && ownWallet.code === 'proof_not_needed', "a sign-in's own wallet needs no proof ('proof_not_needed')")
    const fromUs = await handleWalletChallengeRequest(challengeDeps, challengeInput, {
      headers: new Headers({ 'x-vercel-ip-country': 'US' }),
      clientIp: CLIENT_IP,
    })
    check(fromUs.kind === 'refused' && fromUs.code === 'blocked_place', "a visitor from the US gets no challenge ('blocked_place')")
    const proofSignature = await walletOne.signTypedData(challenge)
    const c2 = await gate(
      await claimInput(giftC, walletOne.address, {
        identityToken: tokenTwo,
        path: 'wallet',
        walletProof: { nonce: challenge.message.nonce, expiresAt: challenge.message.expiresAt.toString(), signature: proofSignature },
      }),
    )
    console.log(`  identity two, with a valid wallet proof for wallet one: ${describe(c2)}`)
    check(c2.kind === 'refused' && c2.code === 'slot_taken', "identity two is refused 'slot_taken'")

    console.log(`\nk. Drop C ${giftC.giftId}: identity three names MOISTc's own address, then a wallet of its own`)
    const k1 = await gate(await claimInput(giftC, token, { identityToken: tokenThree, path: 'wallet' }))
    console.log(`  recipient ${token} (the token): ${describe(k1)}`)
    check(k1.kind === 'refused' && k1.code === 'chain_refused:bad_recipient', "refused 'chain_refused:bad_recipient'")
    const [leftRecord, leftPointer] = await Promise.all([
      admin.exists(slotKey(giftC.giftId, idThree)),
      admin.exists(`${prefix}{g:${SEPOLIA}:${vault.toLowerCase()}:${giftC.giftId}}:rc:${token.toLowerCase()}`),
    ])
    check(leftRecord === 0 && leftPointer === 0, 'the reservation and its recipient pointer were given back at once')
    const k2 = await gate(await claimInput(giftC, walletThree.address, { identityToken: tokenThree, path: 'wallet' }))
    console.log(`  recipient ${walletThree.address} (wallet three): ${describe(k2)}`)
    check(k2.kind === 'approved', "the same person naming its own wallet straight after is 'approved'")

    console.log('\nd. US headers')
    const before = JSON.stringify(counters)
    const d = await gate(await claimInput(giftG, walletOne.address), US)
    console.log(`  ${describe(d)}; calls before ${before}, after ${JSON.stringify(counters)}`)
    check(d.kind === 'refused' && d.code === 'blocked_place', "refused 'blocked_place'")
    check(JSON.stringify(counters) === before, 'no signature check, chain or store call was made')

    console.log('\ne. A wrong declaration hash')
    const e = await gate(
      await claimInput(giftG, walletOne.address, { declarationHash: declarationHash('I am not in the United States.') }),
    )
    console.log(`  ${describe(e)}`)
    check(e.kind === 'refused' && e.code === 'declaration_required', "refused 'declaration_required'")

    console.log('\nf. A recipient that is neither the sign-in wallet nor proven')
    const stranger = privateKeyToAccount(generatePrivateKey()).address
    const f = await gate(await claimInput(giftG, stranger))
    console.log(`  ${stranger}: ${describe(f)}`)
    check(f.kind === 'refused' && f.code === 'recipient_not_own', "refused 'recipient_not_own'")

    console.log(`\ng. Wallet path, gift G ${giftG.giftId}: the stand-in wallet submits the claim itself`)
    const inputG = await claimInput(giftG, walletOne.address, { path: 'wallet' })
    const g = await gate(inputG)
    console.log(`  ${describe(g)}`)
    check(g.kind === 'approved', "result is 'approved'")
    if (g.kind === 'approved') {
      const claimCall = {
        address: vault,
        abi: giftVaultAbi,
        functionName: 'claim',
        args: [giftG.giftId, walletOne.address, inputG.keySignature, g.deadline, g.approval],
      } as const
      // An empty wallet cannot estimate: viem fills in fees for a local account and the node then caps gas at
      // balance divided by fee, which is zero. The claim runs the same whoever submits it, so the funded
      // deployer measures the identical call, and wallet one is funded before it does anything.
      const gas = ((await sepolia.estimateContractGas({ ...claimCall, account: deployer })) * 6n + 4n) / 5n
      const fees = await sepolia.estimateFeesPerGas()
      const maxFeePerGas = fees.maxFeePerGas > RELAYER_PRIORITY_FEE_WEI ? fees.maxFeePerGas : RELAYER_PRIORITY_FEE_WEI
      const l1Fee = await estimateContractL1Fee(sepolia, { ...claimCall, account: deployer })
      const operatorFee = await estimateOperatorFee(sepolia, {
        account: deployer,
        to: vault,
        data: encodeFunctionData({ abi: giftVaultAbi, functionName: 'claim', args: claimCall.args }),
        chain: chainFor['base-sepolia'],
      })
      // Gas times the fee ceiling is what the node checks before it takes the transaction; the L1 part moves
      // between blocks, so it is counted twice.
      fundedWei = gas * maxFeePerGas + 2n * l1Fee + operatorFee
      console.log(
        `  funding wallet one: gas ${gas} x ${maxFeePerGas} wei + 2 x L1 ${l1Fee} + operator ${operatorFee} = ${fundedWei} wei`,
      )
      await deployerIdle()
      await mined(
        await deployerWallet.sendTransaction({ to: walletOne.address, value: fundedWei }),
        `fund wallet one with ${formatEther(fundedWei)} ETH`,
      )
      const walletClient = createWalletClient({
        account: walletOne,
        chain: chainFor['base-sepolia'],
        transport: http(env.BASE_SEPOLIA_RPC, { timeout: 10_000 }),
      })
      const moistcBefore = await balanceOf(walletOne.address)
      const receipt = await mined(
        await walletClient.writeContract({
          ...claimCall,
          account: walletOne,
          gas,
          maxFeePerGas,
          maxPriorityFeePerGas: RELAYER_PRIORITY_FEE_WEI,
        }),
        'claim gift G, sent by wallet one',
      )
      const event = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftClaimed', logs: receipt.logs }).find((l) =>
        isAddressEqual(l.address, vault),
      )
      const moistcAfter = await balanceOf(walletOne.address, receipt.blockNumber)
      walletLeftWei = await sepolia.getBalance({ address: walletOne.address, blockNumber: receipt.blockNumber })
      console.log(
        `  GiftClaimed: gift ${event?.args.giftId}, submitter ${event?.args.submitter}, amount ${event?.args.amount}; ` +
          `wallet one MOISTc ${moistcBefore} to ${moistcAfter}; ETH left ${walletLeftWei} wei of ${fundedWei}`,
      )
      check(
        event !== undefined &&
          event.args.giftId === giftG.giftId &&
          isAddressEqual(event.args.recipient, walletOne.address) &&
          isAddressEqual(event.args.submitter, walletOne.address),
        'the vault emitted GiftClaimed for gift G, submitted by wallet one itself',
      )
      check(moistcAfter - moistcBefore === CENT_GIFT, 'the claim paid wallet one exactly 0.01 MOISTc')
      const entriesG = await approvalEntries(admin, `${prefix}{g:${SEPOLIA}:${vault.toLowerCase()}:${giftG.giftId}}:ap:${idOne}`)
      const paths = entriesG.map((entry) => entry.path)
      check(JSON.stringify(paths) === '["wallet"]', "the store recorded one approval on path 'wallet' before it was handed out")
    }

    console.log(`\nh. Gift H ${giftH.giftId}, personal, ${moistc(overCapGift)}, sized 10 percent over the $100 cap`)
    const h = await gate(await claimInput(giftH, walletOne.address, { path: 'wallet' }))
    console.log(`  ${describe(h)}`)
    check(h.kind === 'refused' && h.code === 'over_cap', "refused 'over_cap'")

    console.log(`\ni. Drop I ${giftI.giftId}, 2 slots of 1 raw unit, relayer path`)
    const i = await gate(await claimInput(giftI, walletOne.address))
    console.log(`  ${describe(i)}`)
    check(i.kind === 'refused' && i.code === 'gas_not_sponsored', "refused 'gas_not_sponsored'")

    // Cases l to o come from their own documentation address, so the first half never shares their bucket.
    const secondIp = '192.0.2.11'
    const tagD = `${prefix}{g:${SEPOLIA}:${vault.toLowerCase()}:${giftD.giftId}}`
    const giftCounterKeys = async (): Promise<string[]> => {
      const found: string[] = []
      let cursor = '0'
      for (let page = 0; page < 1_000; page += 1) {
        const match = `${prefix}rl:gift:${SEPOLIA}:${giftD.giftId}:*`
        const [next, keys] = (await admin.scan(cursor, { match, count: 1_000 })) as [string | number, string[]]
        found.push(...keys)
        cursor = String(next)
        if (cursor === '0') return found
      }
      throw new Error('The scan did not finish in 1,000 pages.')
    }
    const askD = async (recipient: Address, identityToken: string, claimKey = giftD.claimKey) =>
      gate(await claimInput({ giftId: giftD.giftId, claimKey }, recipient, { identityToken, path: 'wallet' }), IN, secondIp)

    console.log(`\nl. Drop D ${giftD.giftId}: six junk requests from a signed-in stand-in, key signature by another key`)
    const notTheKey = privateKeyToAccount(generatePrivateKey())
    const junk: GateResult[] = []
    for (let n = 0; n < 6; n += 1) junk.push(await askD(walletJunk, tokenJunk, notTheKey))
    console.log(`  ${junk.map(describe).join('; ')}`)
    check(junk.every((r) => r.kind === 'refused' && r.code === 'bad_key_signature'), "all six refused 'bad_key_signature'")
    const afterJunk = await giftCounterKeys()
    check(afterJunk.length === 0, `the gift's approval counter was never touched: ${afterJunk.length} counter key(s) in the store`)

    console.log(`\nm and n. Drop D, 2 slots: identity four, five on four's mailbox spelled another way, six, then seven`)
    const n1 = await askD(walletFour, tokenFour)
    console.log(`  identity four: ${describe(n1)}`)
    check(n1.kind === 'approved', "identity four is 'approved'")
    const counter = await giftCounterKeys()
    const counted = counter[0] === undefined ? null : await admin.get(counter[0])
    check(counter.length === 1 && String(counted) === '1', `the gift's approval counter holds that one request: ${String(counted)}`)
    const m = await askD(walletFive, tokenFive)
    console.log(`  identity five, whose sign-in names four's mailbox in other letters with a +tag: ${describe(m)}`)
    check(m.kind === 'refused' && m.code === 'slot_taken', "identity five is refused 'slot_taken': one mailbox, one slot")
    const n2 = await askD(walletSix, tokenSix)
    console.log(`  identity six: ${describe(n2)}`)
    check(n2.kind === 'approved', "identity six is 'approved'")
    const n3 = await askD(walletSeven, tokenSeven)
    console.log(`  identity seven, while four's and six's approvals can still land: ${describe(n3)}`)
    check(n3.kind === 'refused' && n3.code === 'gift_full', "identity seven is refused 'gift_full'")
    check((await admin.exists(`${tagD}:id:${idSeven}`)) === 0, "identity seven's reservation was given back at once")

    console.log(`\no. Drop D: identity four moves to its second wallet ${walletFourB}`)
    const o1 = await askD(walletFourB, tokenFour)
    console.log(`  while four's first approval can still land: ${describe(o1)}`)
    check(o1.kind === 'refused' && o1.code === 'slot_taken', "refused 'slot_taken', and the first slot is kept")
    // Wait on chain time itself, never on a guessed block time, until both of drop D's approvals have lapsed.
    const lastDeadline = [n1, n2].reduce((max, r) => (r.kind === 'approved' && r.deadline > max ? r.deadline : max), 0n)
    for (let attempt = 0; (await sepolia.getBlock()).timestamp <= lastDeadline; attempt += 1) {
      if (attempt >= 600) throw new Error(`Chain time never passed ${lastDeadline}.`)
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
    console.log(`  chain time is past four's and six's deadlines, the last ${lastDeadline}`)
    const o2 = await askD(walletFourB, tokenFour)
    console.log(`  four's second wallet, after its first approval lapsed unclaimed: ${describe(o2)}`)
    check(o2.kind === 'refused' && o2.code === 'cooling_down', "refused 'cooling_down': the lapse costs four 15 minutes")
    const [fourSlot, oldPointer, fourLapses] = await Promise.all([
      admin.exists(`${tagD}:id:${idFour}`),
      admin.exists(`${tagD}:rc:${walletFour.toLowerCase()}`),
      admin.hlen(`${tagD}:lp:${idFour}`),
    ])
    check(
      fourSlot === 0 && oldPointer === 0 && fourLapses === 1,
      `four's lapsed slot was released (${fourSlot} record, ${oldPointer} pointer left) and its lapse kept (${fourLapses} on record)`,
    )

    console.log(`\np. Drop D: six asks again after its approval lapsed, then seven, refused 'gift_full' in case n, asks again`)
    const p1 = await askD(walletSix, tokenSix)
    console.log(`  identity six, the same request as before: ${describe(p1)}`)
    check(p1.kind === 'refused' && p1.code === 'cooling_down', "identity six is refused 'cooling_down'")
    check((await admin.hlen(`${tagD}:lp:${idSix}`)) === 1, "six's lapse is on record")
    const p2 = await askD(walletSeven, tokenSeven)
    console.log(`  identity seven, within four's and six's cooldown: ${describe(p2)}`)
    check(p2.kind === 'approved', "identity seven is 'approved': the people who let approvals lapse hold no slot")

    console.log(`\nq. Gift E ${giftE.giftId}: a relayed claim whose relayer lock stays busy, then another person`)
    // The relayer here keeps this run's test prefix, so the busy lock is a test key and the shared relayer's
    // production lock is never held by this script.
    const busyKey = `${prefix}lock:relayer:${SEPOLIA}`
    const busyNetwork = deps.networks[SEPOLIA]
    if (busyNetwork === undefined) throw new Error('No Base Sepolia network in the gate deps.')
    // Every try at the busy lock is timed, so the wait itself is measured, apart from the checks before it.
    const lockTries: number[] = []
    const timedRedis = new Proxy(store.redis, {
      get(object, property, receiver) {
        const value: unknown = Reflect.get(object, property, receiver)
        if (property !== 'set' || typeof value !== 'function') return value
        return (key: unknown, ...rest: unknown[]) => {
          if (key === busyKey) lockTries.push(Date.now())
          return (value as (...a: unknown[]) => unknown).apply(object, [key, ...rest])
        }
      },
    })
    const busyRelayer = { ...busyNetwork.relayer, store: { redis: timedRedis, prefix } }
    const busyDeps: GateDeps = { ...deps, networks: { [SEPOLIA]: { ...busyNetwork, relayer: busyRelayer } } }
    await admin.set(busyKey, `another-holder-${runId}`, { px: 60_000 })
    const tagE = `${prefix}{g:${SEPOLIA}:${vault.toLowerCase()}:${giftE.giftId}}`
    const q1 = await handleClaimRequest(busyDeps, await claimInput(giftE, walletEight, { identityToken: tokenEight }), { headers: IN, clientIp: secondIp })
    await admin.del(busyKey)
    const waitedMs = (lockTries.at(-1) ?? 0) - (lockTries[0] ?? 0)
    console.log(`  identity eight, relayer path: ${describe(q1)}; ${lockTries.length} tries at the lock over ${waitedMs} ms`)
    check(q1.kind === 'refused' && q1.code === 'relayer_busy', "identity eight is refused 'relayer_busy'")
    check(
      lockTries.length > 1 && waitedMs >= 8_500 && waitedMs <= 10_000,
      `the gate kept trying the busy lock for about 10 s before giving up: ${waitedMs} ms`,
    )
    const [liveLeft, recordLeft, slotLeft] = await Promise.all([
      admin.hlen(`${tagE}:live`),
      admin.exists(`${tagE}:ap:${idEight}`),
      admin.exists(`${tagE}:id:${idEight}`),
    ])
    check(
      liveLeft === 0 && recordLeft === 0 && slotLeft === 0,
      `the unsent approval left no live entry (${liveLeft}), record (${recordLeft}) or reservation (${slotLeft})`,
    )
    const q2 = await gate(await claimInput(giftE, walletNine, { identityToken: tokenNine, path: 'wallet' }), IN, secondIp)
    console.log(`  identity nine, wallet path: ${describe(q2)}`)
    check(q2.kind === 'approved', "identity nine is 'approved' for gift E's one slot")

    console.log(`\nr. Gifts R1 ${giftR1.giftId} and R2 ${giftR2.giftId}: identities ten and eleven send relayed claims at once`)
    const thirdIp = '192.0.2.12'
    const [inputR1, inputR2] = await Promise.all([
      claimInput(giftR1, walletTen, { identityToken: tokenTen }),
      claimInput(giftR2, walletEleven, { identityToken: tokenEleven }),
    ])
    // Each gift's creation block is found and stored first, the slow first-time step, so both requests reach
    // the relayer together and the second reads the nonce just after the first is sent.
    for (const gift of [giftR1, giftR2]) {
      const onChain = await readGift(sepolia, vault, gift.giftId)
      const warmed = await cachedGiftValue(
        { store, mainnetClient: mainnet, client: sepolia, deployBlock },
        onChain,
        { chainId: SEPOLIA, vault, giftId: gift.giftId },
      )
      console.log(`  gift ${gift.giftId} valued ahead: ${warmed.kind}`)
    }
    const linesBeforeR = relayerLogs.length
    const sentInR = () => relayerLogs.slice(linesBeforeR).filter((l) => l.event === 'relayer_sent').length
    // The relayer's receipt wait is held until both claims are sent, at most 30 s, so the second send always
    // goes out while the first is still in flight for the relayer; nothing else about either send changes.
    const heldClient = new Proxy(chainReads, {
      get(object, property, receiver) {
        const value: unknown = Reflect.get(object, property, receiver)
        if (property !== 'waitForTransactionReceipt' || typeof value !== 'function') return value
        return async (...args: unknown[]) => {
          for (let tries = 0; tries < 120 && sentInR() < 2; tries += 1) await new Promise((resolve) => setTimeout(resolve, 250))
          return (value as (...a: unknown[]) => unknown).apply(object, args)
        }
      },
    })
    const network = deps.networks[SEPOLIA]
    if (network === undefined) throw new Error('No Base Sepolia network in the gate deps.')
    const heldDeps: GateDeps = { ...deps, networks: { [SEPOLIA]: { ...network, relayer: { ...network.relayer, client: heldClient } } } }
    const [r1, r2] = await Promise.all([
      handleClaimRequest(heldDeps, inputR1, { headers: IN, clientIp: thirdIp }),
      handleClaimRequest(heldDeps, inputR2, { headers: IN, clientIp: thirdIp }),
    ])
    const linesR = relayerLogs.slice(linesBeforeR)
    console.log(`  identity ten: ${describe(r1)}`)
    console.log(`  identity eleven: ${describe(r2)}`)
    check(r1.kind === 'relayed' && r2.kind === 'relayed', "both claims are 'relayed'")
    check(
      [r1, r2].every((r) => !(r.kind === 'refused' && r.code === 'relay_failed:relayer_unsettled')),
      "neither was refused 'relay_failed:relayer_unsettled'",
    )
    const sentNonces = linesR
      .filter((l) => l.event === 'relayer_sent')
      .map((l) => BigInt(l.nonce ?? '0'))
      .sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
    check(
      sentNonces.length === 2 && sentNonces[1] === (sentNonces[0] ?? 0n) + 1n,
      `the relayer sent them back to back, nonces ${sentNonces.join(' and ')}`,
    )
    const firstSent = linesR.find((l) => l.event === 'relayer_sent')
    const firstCounted = linesR.findIndex((l) => l.event === 'relayer_spent' && l.giftId === firstSent?.giftId)
    const secondReserved = linesR.findIndex((l) => l.event === 'relayer_spend_reserved' && l.giftId !== firstSent?.giftId)
    check(
      secondReserved >= 0 && firstCounted >= 0 && secondReserved < firstCounted,
      "the second read the nonce and reserved its spend before the first's receipt was counted",
    )
    check(
      !linesR.some((l) => l.event === 'relayer_nonce_unsettled' || l.event === 'relayer_nonce_reset'),
      'the relayer never called itself unsettled and never reset its nonce',
    )
    const lagging = linesR.filter((l) => l.event === 'relayer_node_lagging').length
    console.log(`  times the node had not yet counted the first send but knew it by hash: ${lagging}`)
    for (const [r, gift, wallet] of [
      [r1, giftR1, walletTen],
      [r2, giftR2, walletEleven],
    ] as const) {
      if (r.kind !== 'relayed') continue
      await waitForBlock(r.blockNumber)
      const receipt = await sepolia.getTransactionReceipt({ hash: r.hash })
      receipts.push(receipt)
      const event = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftClaimed', logs: receipt.logs }).find(
        (l) => isAddressEqual(l.address, vault) && l.args.giftId === gift.giftId,
      )
      check(
        event !== undefined &&
          isAddressEqual(event.args.recipient, wallet) &&
          isAddressEqual(event.args.submitter, relayer) &&
          event.args.amount === CENT_GIFT,
        `the vault emitted GiftClaimed for gift ${gift.giftId} to its own wallet, submitted by the relayer, 0.01 MOISTc`,
      )
    }

    console.log('\nj. bootCheck')
    const boot = await bootCheck(source)
    console.log(`  the real environment: ${JSON.stringify(boot)}`)
    check(boot.ok, 'ok with the real environment')
    const noApp = await bootCheck({ ...source, NEXT_PUBLIC_PRIVY_APP_ID: undefined })
    console.log(`  a copy without the Privy app id: ${JSON.stringify(noApp)}`)
    check(!noApp.ok && noApp.problems.includes('Environment variables missing NEXT_PUBLIC_PRIVY_APP_ID.'), 'not ok without the Privy app id')

    console.log('\nThe log')
    const written = JSON.stringify(logs).toLowerCase()
    const secrets = [
      ...users.keys(),
      ...[...users.values()].map((user) => user.email),
      identityEnv.IDENTITY_HASH_KEY.slice(2),
      env.SEPOLIA_APPROVER_KEY.slice(2),
      env.SEPOLIA_RELAYER_KEY.slice(2),
      deployerKey.data.slice(2),
      inputA.keySignature.slice(2),
      inputG.keySignature.slice(2),
      proofSignature.slice(2),
      ...(c1.kind === 'approved' ? [c1.approval.slice(2)] : []),
      ...(k2.kind === 'approved' ? [k2.approval.slice(2)] : []),
      ...(g.kind === 'approved' ? [g.approval.slice(2)] : []),
      ...[n1, n2, p2, q2].flatMap((r) => (r.kind === 'approved' ? [r.approval.slice(2)] : [])),
    ]
    check(logs.length === 30, `one line per request: ${logs.length} lines for 30 requests`)
    check(logs.filter((l) => l.event === 'claim_refused').length === 20, 'twenty refusals, each logged once')
    check(secrets.every((secret) => !written.includes(secret.toLowerCase())), 'no token, email, key or signature in any line')
  } finally {
    console.log('\nCleanup')
    for (const gift of made) {
      const state = (await readGift(sepolia, vault, gift.giftId)).state
      if (state !== GiftState.Open) continue
      if (gift.slots > 1) {
        const call = await sepolia.simulateContract({
          address: vault,
          abi: giftVaultAbi,
          functionName: 'close',
          args: [gift.giftId],
          account: deployer,
        })
        await deployerIdle()
        await mined(await deployerWallet.writeContract(call.request), `close ${gift.label}`)
      } else {
        const signature = await gift.claimKey.signTypedData({
          domain,
          types: moiTypes,
          primaryType: 'Decline',
          message: { giftId: gift.giftId },
        })
        const call = await sepolia.simulateContract({
          address: vault,
          abi: giftVaultAbi,
          functionName: 'decline',
          args: [gift.giftId, signature],
          account: deployer,
        })
        await deployerIdle()
        await mined(await deployerWallet.writeContract(call.request), `decline ${gift.label}`)
      }
    }
    const states = await Promise.all(made.map(async (gift) => (await readGift(sepolia, vault, gift.giftId)).state))
    console.log(`  gift states now: ${made.map((gift, n) => `${gift.giftId} ${states[n]}`).join(', ')} (2 claimed, 3 declined, 4 closed)`)
    check(states.every((state) => state !== GiftState.Open), 'no gift this run made is still open')
    // Other proofs create and settle gifts on the same vault, so the owed total is exact only when the chain
    // shows no other sender's MOISTc gift made or settled during the run; otherwise it must have moved by exactly
    // what other senders' open gifts moved, and if even that cannot be read, by none of this run's gifts.
    const end = await sepolia.getBlock()
    const owedEnd = await liabilities(end.number)
    const ours = new Set(made.map((gift) => gift.giftId))
    let others: { before: Awaited<ReturnType<typeof owedOnOtherGifts>>; after: Awaited<ReturnType<typeof owedOnOtherGifts>> } | undefined
    try {
      others = { before: await owedOnOtherGifts(start.number, ours), after: await owedOnOtherGifts(end.number, ours) }
    } catch (error) {
      console.log(`  other senders' gifts could not be read: ${error instanceof Error ? error.message : String(error)}`)
    }
    const otherGiftsMade = others === undefined ? 0n : others.after.next - others.before.next - BigInt(ours.size)
    if (others !== undefined && others.before.owed === others.after.owed && otherGiftsMade === 0n) {
      console.log(`  owed check: exact, no other sender's MOISTc gift was made or settled between blocks ${start.number} and ${end.number}`)
      check(owedEnd === owedStart, `the vault owes ${moistc(owedEnd)}, as before this run`)
    } else if (others !== undefined) {
      const moved = others.after.owed - others.before.owed
      console.log(
        `  owed check: other senders, ${otherGiftsMade} gift(s) of theirs made in these blocks; their open MOISTc gifts went from ` +
          `${moistc(others.before.owed)} to ${moistc(others.after.owed)}`,
      )
      check(
        owedEnd - owedStart === moved,
        `the vault owes ${moistc(owedEnd)}, ${moistc(owedStart)} before this run moved by exactly the other senders' ${moved} raw`,
      )
    } else {
      const atEnd = (giftId: bigint) =>
        sepolia.readContract({ address: vault, abi: giftVaultAbi, functionName: 'getGift', args: [giftId], blockNumber: end.number })
      const left = (await Promise.all(made.map((gift) => atEnd(gift.giftId)))).reduce(
        (sum, gift) => (gift.state === GiftState.Open ? sum + BigInt(gift.slots - gift.claimed) * gift.amountPerSlot : sum),
        0n,
      )
      console.log("  owed check: none of this run's gifts, since other senders' gifts could not be read")
      check(left === 0n, `this run's gifts owe ${moistc(left)} of the vault's ${moistc(owedEnd)}`)
    }
    const { deleted, left } = await sweep(admin, prefix)
    console.log(`  deleted ${deleted} store key(s) under ${prefix}`)
    check(left === 0, `a final scan for ${prefix}* finds ${left} key(s)`)
  }

  console.log('\nTest ETH spent')
  const lastBlock = receipts.reduce((max, r) => (r.blockNumber > max ? r.blockNumber : max), start.number)
  const byReceipts = receipts.reduce((sum, r) => sum + feeOf(r), 0n)
  const [deployerEthEnd, relayerEthEnd] = await Promise.all([
    sepolia.getBalance({ address: deployer.address, blockNumber: lastBlock }),
    sepolia.getBalance({ address: relayer, blockNumber: lastBlock }),
  ])
  const outOfOurWallets = deployerEthStart - deployerEthEnd + (relayerEthStart - relayerEthEnd)
  for (const r of receipts) console.log(`  ${r.transactionHash}: gas ${r.gasUsed}, ${formatEther(feeOf(r))} ETH`)
  console.log(
    `  ${receipts.length} transactions, ${formatEther(byReceipts)} ETH in fees; ${formatEther(outOfOurWallets)} ETH left ` +
      `the deployer and relayer, of which ${formatEther(walletLeftWei)} ETH stays with stand-in wallet one`,
  )
  // Other proofs may send from the same two wallets while this one runs. Their nonces over this run's blocks
  // say whether anything but this run's own transactions left them.
  const sentBy = async (address: Address) =>
    (await sepolia.getTransactionCount({ address, blockNumber: lastBlock })) -
    (await sepolia.getTransactionCount({ address, blockNumber: start.number }))
  const [deployerSent, relayerSent] = await Promise.all([sentBy(deployer.address), sentBy(relayer)])
  const ownSends = receipts.filter((r) => isAddressEqual(r.from, deployer.address) || isAddressEqual(r.from, relayer)).length
  const othersSent = deployerSent + relayerSent - ownSends
  console.log(`  the deployer sent ${deployerSent} and the relayer ${relayerSent} transactions in these blocks; ${ownSends} were this run's`)
  if (othersSent === 0) {
    check(outOfOurWallets === byReceipts + walletLeftWei, 'every wei that left is a fee in a receipt or still in wallet one')
  } else {
    console.log(`  ${othersSent} transaction(s) from another sender spent from these wallets too, so only the lower bound holds`)
    check(othersSent > 0 && outOfOurWallets >= byReceipts + walletLeftWei, "at least this run's fees and wallet one's share left the wallets")
  }
  check(outOfOurWallets < SPEND_CAP_WEI, 'spend stays under the 0.004 test ETH cap')

  if (failures > 0) {
    console.log(`\nprove-gate: ${failures} check(s) failed.`)
    process.exitCode = 1
    return
  }
  console.log('\nprove-gate: every case matched.')
}

main().catch((error: unknown) => {
  const short = error instanceof Error ? (error as { shortMessage?: string }).shortMessage : undefined
  console.error(`prove-gate: ${short ?? (error instanceof Error ? error.message : String(error))}`)
  process.exitCode = 1
})
