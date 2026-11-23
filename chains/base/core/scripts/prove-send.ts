// Proves the send path, whole, against the live networks. Nothing is signed for a transaction and nothing is sent
// on chain: every bundle is an eth_simulateV1 run. Store writes go under a throwaway test prefix, and every key
// this run made is deleted at the end, so a real hold in the production store is never lifted by a proof.
// 1. Base Sepolia, the token watch: MOISTc has no review under the test prefix, so checkToken holds it; the
//    snapshot is then recorded through review-token's reviewToken, and checkToken answers ok.
// 2. Base Sepolia, the gift bundle against the real vault, with MOISTc. Aero has no pools there, so the USDC
//    approval and the swap are skipped and the bundle starts from a buyer that already holds MOISTc (the
//    deployer's address; its key is never read): the stock approval for exactly amountPerSlot times slots and
//    createGift, both with Moi's Builder Code, simulated twice, the second time at the gas limits handed over.
// 3. Base mainnet, prepareGift for three launch stocks: the token watch, the quote, the price and pool checks,
//    the price judged at the quote's deadline, the cap headroom, the bundle simulated through the stock approval
//    and ending with a read of the pool, then the price and the cap judged again on that pool after the swap.
//    There is no vault on mainnet yet, so each answers vault_not_deployed after those checks, and the log
//    line shows what it proved. The feed is read again at the quote block to show the gap before and after.
// 4. The send ceiling, against the real store: twelve sends from one address pass and the thirteenth is refused,
//    prepareGift answers rate_limited for that address and for a request with no platform address, and the
//    same address still has its whole request ceiling. The limiter's own keys expire by themselves in two minutes.
// Reads BASE_SEPOLIA_RPC, BASE_MAINNET_RPC, SEPOLIA_DEPLOYER_ADDRESS and the store settings; no key.
// Run: npm run prove:send
import { randomBytes } from 'node:crypto'
import { formatUnits, getAddress, isAddress, toHex, zeroAddress, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { z } from 'zod'
import { erc20Abi } from '../src/abi/erc20.ts'
import { BASE_MAINNET_CHAIN_ID } from '../src/aero.ts'
import { BUILDER_CODE, carriesBuilderCode, DATA_SUFFIX } from '../src/builderCode.ts'
import { assertChainId, makePublicClient } from '../src/chain.ts'
import { clientAddressKeys } from '../src/clientAddress.ts'
import { DECLARATION_V1_HASH } from '../src/declaration.ts'
import { loadSepoliaDeployment } from '../src/deployment.ts'
import { moiDomain, moiTypes } from '../src/eip712.ts'
import { loadMainnetReadEnv, loadStoreEnv } from '../src/env.ts'
import { BASE_SEPOLIA_CHAIN_ID } from '../src/gateTokens.ts'
import { poolGapBps, readPriceInputs } from '../src/price.ts'
import { quoteDeadline } from '../src/quote.ts'
import { LIMITS, checkLimits, makeLimiters, type Limiters } from '../src/ratelimit.ts'
import {
  SEND_POOL_GAP_LIMIT_BPS,
  amountPerSlotFor,
  bundleGift,
  fitsWithHeadroom,
  judgeAtCreation,
  prepareGift,
  type SendLogLine,
} from '../src/send.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'
import { makeStore, type Store } from '../src/store.ts'
import { checkToken, holdKey, readHold, reviewedKey, type TokenWatchDeps } from '../src/tokenWatch.ts'
import { giftValue } from '../src/value.ts'
import { readProjectEnv } from './project-env.ts'
import { reviewToken } from './review-token.ts'

const MAINNET_STOCKS_NEEDED = 3
const MAINNET_USDC_IN = 20_000_000n
// A stand-in minimum out that does not divide by the slot count, so the rounding shows.
const SEPOLIA_MIN_OUT = 10_000_001n
const SEPOLIA_SLOTS = 3
const PAUSE_MS = 2_500
// 203.0.113.0/24 and 198.51.100.0/24 are reserved for documentation, so no real caller shares these buckets.
const GERMANY = { headers: new Headers({ 'x-vercel-ip-country': 'DE' }), clientIp: '203.0.113.7' }
const BUSY_SENDER = `198.51.100.${1 + (randomBytes(1)[0] ?? 0) % 250}`
// Both keys of one token share its hash tag, so one script may delete them together.
const DELETE_TOKEN_KEYS = `#!lua flags=allow-key-locking
return redis.call('DEL', KEYS[1], KEYS[2])`

let failures = 0
function check(ok: boolean, what: string): void {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures += 1
}

const pause = () => new Promise((resolve) => setTimeout(resolve, PAUSE_MS))
const suffixed = (data: Hex) => data.endsWith(DATA_SUFFIX.slice(2)) && carriesBuilderCode(data)
const freshAddress = (): Address => getAddress(toHex(randomBytes(20)))

async function main(): Promise<void> {
  const source = readProjectEnv()
  const sepoliaRpc = z.url({ protocol: /^https$/ }).safeParse(source.BASE_SEPOLIA_RPC)
  if (!sepoliaRpc.success) throw new Error('Environment variable missing or malformed: BASE_SEPOLIA_RPC.')
  const funded = source.SEPOLIA_DEPLOYER_ADDRESS
  if (funded === undefined || !isAddress(funded)) throw new Error('Environment variable missing or malformed: SEPOLIA_DEPLOYER_ADDRESS.')
  const deployer = getAddress(funded)
  const mainnetEnv = loadMainnetReadEnv(source)
  const prefix = `moi:test:send-${randomBytes(6).toString('hex')}:`
  const store = makeStore(loadStoreEnv(source), { prefix })
  const limiters = makeLimiters(store, new Map())
  const made: Array<readonly [number, Address]> = []

  const deployment = loadSepoliaDeployment()
  const sepolia = makePublicClient('base-sepolia', sepoliaRpc.data)
  const mainnet = makePublicClient('base', mainnetEnv.BASE_MAINNET_RPC)
  await assertChainId(sepolia, BASE_SEPOLIA_CHAIN_ID)
  await assertChainId(mainnet, BASE_MAINNET_CHAIN_ID)
  console.log(`prove-send: store prefix ${prefix} (deleted at the end). Simulations only; nothing is sent on chain.`)

  try {
    await proveSepolia(store, sepolia, mainnet, deployment, deployer, made)
    await proveMainnet(store, limiters, mainnet, made)
    await proveCeiling(store, limiters, mainnet)
  } finally {
    let deleted = 0
    for (const [chainId, token] of made) {
      deleted += Number(await store.redis.eval(DELETE_TOKEN_KEYS, [reviewedKey(store, chainId, token), holdKey(store, chainId, token)], []))
    }
    console.log(`\nCleanup: deleted ${deleted} test keys under ${prefix}.`)
  }

  console.log(failures === 0 ? '\nprove-send: every check passed.' : `\nprove-send: ${failures} check(s) failed.`)
  process.exitCode = failures === 0 ? 0 : 1
}

async function proveSepolia(
  store: Store,
  client: ReturnType<typeof makePublicClient>,
  mainnet: ReturnType<typeof makePublicClient>,
  deployment: ReturnType<typeof loadSepoliaDeployment>,
  buyer: Address,
  made: Array<readonly [number, Address]>,
): Promise<void> {
  const { vault, moistc } = deployment
  const chainId = BASE_SEPOLIA_CHAIN_ID
  const head = await client.getBlock({ blockTag: 'latest' })
  const block = head.number
  const at = { number: head.number, timestamp: head.timestamp }
  const watch: TokenWatchDeps = { client, chainId, vault, store }
  made.push([chainId, moistc])

  console.log(`\n1. Base Sepolia token watch, MOISTc ${moistc}, vault ${vault}, block ${block}`)
  const before = await checkToken(watch, moistc, at)
  const hold = await readHold(store, chainId, moistc)
  check(before === 'under_review', `with no review, checkToken answers ${before}`)
  check(typeof hold === 'object' && hold.reason === 'no_review', `and holds the token: ${JSON.stringify(hold, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`)
  check(await reviewToken(watch, moistc, 'MOISTc', block), 'review-token records the reviewed snapshot')
  const after = await checkToken(watch, moistc, at)
  check(after === 'ok', `after the review, checkToken answers ${after}`)

  console.log('\n2. Base Sepolia gift bundle against the real vault, MOISTc')
  console.log('  Aero has no pools on Base Sepolia, so the USDC approval and the swap are skipped: the bundle starts')
  console.log(`  from a buyer that already holds MOISTc, the deployer ${buyer}, and runs the stock approval and createGift.`)
  const amountPerSlot = amountPerSlotFor(SEPOLIA_MIN_OUT, SEPOLIA_SLOTS)
  const total = amountPerSlot * BigInt(SEPOLIA_SLOTS)
  console.log(`  stand-in minimum out ${SEPOLIA_MIN_OUT} raw over ${SEPOLIA_SLOTS} slots: ${amountPerSlot} a slot, ${total} in all (rounded down)`)
  check(amountPerSlot === 3_333_333n && total === 9_999_999n, 'amountPerSlot is the minimum out divided by the slots, rounded down')
  const held = await client.readContract({ address: moistc, abi: erc20Abi, functionName: 'balanceOf', args: [buyer], blockNumber: block })
  check(held >= total, `the buyer holds ${formatUnits(held, 8)} MOISTc, enough for the gift`)

  const value = await giftValue({ chainId, mainnetClient: mainnet }, { token: moistc, amountPerSlot, slots: SEPOLIA_SLOTS }, 0n)
  if (value.kind === 'priced') {
    const fits = fitsWithHeadroom(SEPOLIA_SLOTS, value.perSlotUsd8, value.totalUsd8)
    console.log(`  value at the NVDA stand-in price: $${formatUnits(value.totalUsd8, 8)} in all (${value.basis})`)
    check(fits, 'the gift fits the drop cap with 5 percent headroom')
  } else {
    check(false, `the stand-in price was refused: ${value.reason}`)
  }

  const claimKey = privateKeyToAccount(generatePrivateKey())
  const keyProof = await claimKey.signTypedData({
    domain: moiDomain(chainId, vault),
    types: moiTypes,
    primaryType: 'KeyProof',
    message: { sender: buyer },
  })
  const terms = {
    slots: SEPOLIA_SLOTS,
    claimKey: claimKey.address,
    opensAt: 0n,
    expiry: head.timestamp + 2n * 86_400n,
    gateToken: zeroAddress,
    gateMin: 0n,
    sealedNote: '0x' as Hex,
  }
  console.log(`  claim key ${claimKey.address}, made in memory; its key proof is signed for this buyer, vault and chain`)
  let why = ''
  const bundle = await bundleGift(client, { chainId, buyer, token: moistc, vault, terms, amountPerSlot, keyProof, onTopOf: block }, (detail) => {
    why = detail
  })
  if (typeof bundle === 'string') {
    check(false, `the bundle was refused: ${bundle} (${why})`)
    return
  }
  const [approve, create] = bundle.calls
  console.log(`  simulated on top of block ${block}: ${JSON.stringify(bundle.simulated)}`)
  check(suffixed(approve.data) && suffixed(create.data), `both calls end with the Builder Code ${BUILDER_CODE}`)
  check(bundle.simulated.vaultStockChange === total.toString(), `the vault's balance rose by exactly ${total}`)
  check(bundle.simulated.liabilitiesChange === total.toString(), `the vault's liabilities rose by exactly ${total}`)
  check(bundle.simulated.buyerStockChange === (-total).toString(), `the buyer's balance fell by exactly ${total}`)
  console.log(`  gas handed over: stock approval ${approve.gas}, createGift ${create.gas} (1.2 times the simulated use, proven by the second run)`)
}

async function proveMainnet(
  store: Store,
  limiters: Limiters,
  client: ReturnType<typeof makePublicClient>,
  made: Array<readonly [number, Address]>,
): Promise<void> {
  const chainId = BASE_MAINNET_CHAIN_ID
  console.log(`\n3. Base mainnet prepareGift, $${formatUnits(MAINNET_USDC_IN, 6)} personal gifts; no vault on mainnet yet`)
  let through = 0
  for (const stock of LAUNCH_STOCKS) {
    if (through >= MAINNET_STOCKS_NEEDED) break
    await pause()
    const block = await client.getBlockNumber({ cacheTime: 0 })
    made.push([chainId, stock.token])
    if (!(await reviewToken({ client, chainId, vault: null, store }, stock.token, stock.ticker, block))) {
      check(false, `${stock.ticker}: the review under the test prefix was not recorded`)
      continue
    }
    await pause()
    const buyer = freshAddress()
    const claimKey = privateKeyToAccount(generatePrivateKey())
    // With no vault there is no domain to bind a key proof to, so any well-formed signature stands in; it is
    // never checked and nothing is handed out.
    const keyProof = await claimKey.signTypedData({ domain: moiDomain(chainId, zeroAddress), types: moiTypes, primaryType: 'KeyProof', message: { sender: buyer } })
    const request = {
      chainId,
      stock: stock.token,
      usdcIn: MAINNET_USDC_IN.toString(),
      buyer,
      slots: 1,
      claimKey: claimKey.address,
      keyProof,
      opensAt: '0',
      expiry: ((await client.getBlock({ blockNumber: block })).timestamp + 7n * 86_400n).toString(),
      gateToken: zeroAddress,
      gateMin: '0',
      sealedNote: '0x',
      declarationHash: DECLARATION_V1_HASH,
    }
    const lines: SendLogLine[] = []
    const result = await prepareGift({ mainnetClient: client, vault: null, store, limiters, log: (line) => lines.push(line) }, request, GERMANY)
    const line = lines[0]
    console.log(`  ${stock.ticker}: ${result.kind === 'refuse' ? result.code : result.kind}; log ${JSON.stringify(line)}`)
    if (result.kind === 'refuse' && result.code === 'vault_not_deployed') {
      const spent = BigInt(line?.simulated?.usdcSpent ?? '-1')
      const received = BigInt(line?.simulated?.stockReceived ?? '-1')
      check(spent === MAINNET_USDC_IN && received > 0n, `${stock.ticker}: simulated through the stock approval, $${formatUnits(spent, 6)} in, ${received} raw out`)
      const after = BigInt(line?.simulated?.poolMidAfterUsd8 ?? '0')
      const inputs = await readPriceInputs(client, stock, BigInt(line?.blockNumber ?? '0'))
      const basis = judgeAtCreation(inputs, quoteDeadline(inputs.blockTimestamp), after, SEND_POOL_GAP_LIMIT_BPS)
      console.log(
        `  ${stock.ticker}: feed $${formatUnits(inputs.answer, 8)}, ${inputs.blockTimestamp - inputs.updatedAt} s old; pool ` +
          `$${formatUnits(inputs.poolMidUsd8, 8)} before the swap (${poolGapBps(inputs.poolMidUsd8, inputs.answer)} bps), ` +
          `$${formatUnits(after, 8)} after it (${poolGapBps(after, inputs.answer)} bps); at the deadline ${basis.kind === 'fresh' ? basis.basis : basis.detail}`,
      )
      // A buy of the stock with USDC can only raise its price, so this also shows the read came after the swap.
      check(after > 0n && after >= inputs.poolMidUsd8, `${stock.ticker}: the bundle read the pool after the swap and judged the gift there`)
      through += 1
    } else if (result.kind === 'refuse' && ['price_unavailable', 'pool_unfair', 'quote_refused:impact_too_high', 'quote_refused:partial_fill', 'quote_refused:multiplier_change'].includes(result.code)) {
      console.log(`  ${stock.ticker}: refused for a market reason, trying the next stock`)
    } else {
      check(false, `${stock.ticker}: unexpected answer ${result.kind === 'refuse' ? result.code : result.kind}`)
    }
  }
  check(through === MAINNET_STOCKS_NEEDED, `${through} of ${MAINNET_STOCKS_NEEDED} mainnet stocks went through the stock approval`)
}

async function proveCeiling(store: Store, limiters: Limiters, client: ReturnType<typeof makePublicClient>): Promise<void> {
  console.log(`\n4. The send ceiling, ${LIMITS.sendPerMinute} a minute for one address, against the real store`)
  // The library's sliding window weighs the previous minute by a rounded-down share, so a burst that crosses a
  // minute boundary can let one more through. Start the burst early in a minute so it ends inside it.
  const msIntoMinute = Date.now() % 60_000
  if (msIntoMinute > 40_000) await new Promise((resolve) => setTimeout(resolve, 60_000 - msIntoMinute + 1_000))

  const keys = clientAddressKeys(BUSY_SENDER, { ipv4Aggregate: true })
  const counted = { clientKey: keys.address, ...(keys.aggregate === undefined ? {} : { aggregateKey: keys.aggregate }), counting: 'send' as const }
  const answers: string[] = []
  for (let i = 0; i < LIMITS.sendPerMinute + 1; i += 1) answers.push(await checkLimits(limiters, counted))
  const passed = answers.slice(0, LIMITS.sendPerMinute)
  check(passed.every((answer) => answer === 'ok'), `sends 1 to ${LIMITS.sendPerMinute} from one address are counted and pass`)
  check(answers[LIMITS.sendPerMinute] === 'limited', `send ${LIMITS.sendPerMinute + 1} is ${answers[LIMITS.sendPerMinute]}`)

  const stock = LAUNCH_STOCKS[0]
  if (stock === undefined) throw new Error('No launch stock.')
  const claimKey = privateKeyToAccount(generatePrivateKey())
  const buyer = freshAddress()
  const request = {
    chainId: BASE_MAINNET_CHAIN_ID,
    stock: stock.token,
    usdcIn: MAINNET_USDC_IN.toString(),
    buyer,
    slots: 1,
    claimKey: claimKey.address,
    keyProof: await claimKey.signTypedData({ domain: moiDomain(BASE_MAINNET_CHAIN_ID, zeroAddress), types: moiTypes, primaryType: 'KeyProof', message: { sender: buyer } }),
    opensAt: '0',
    expiry: (BigInt(Math.floor(Date.now() / 1000)) + 7n * 86_400n).toString(),
    gateToken: zeroAddress,
    gateMin: '0',
    sealedNote: '0x',
    declarationHash: DECLARATION_V1_HASH,
  }
  // A client whose every read throws: a request the ceiling refuses must never reach the chain.
  let reads = 0
  const untouched = new Proxy(client, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver)
      if (typeof value !== 'function') return value
      return () => {
        reads += 1
        throw new Error('The chain was read.')
      }
    },
  })
  const lines: SendLogLine[] = []
  const deps = { mainnetClient: untouched, vault: null, store, limiters, log: (line: SendLogLine) => lines.push(line) }
  const busy = await prepareGift(deps, request, { ...GERMANY, clientIp: BUSY_SENDER })
  check(
    busy.kind === 'refuse' && busy.code === 'rate_limited' && lines[0]?.detail === 'client_address' && reads === 0,
    `prepareGift from that address: ${busy.kind === 'refuse' ? busy.code : busy.kind}, ${reads} chain reads`,
  )
  const nowhere = await prepareGift(deps, request, { ...GERMANY, clientIp: '' })
  check(
    nowhere.kind === 'refuse' && nowhere.code === 'rate_limited' && lines[1]?.detail === 'no_client_address' && reads === 0,
    `prepareGift with no platform address: ${nowhere.kind === 'refuse' ? nowhere.code : nowhere.kind}, ${reads} chain reads`,
  )
  const claiming = await checkLimits(limiters, { clientKey: keys.address })
  check(claiming === 'ok', `the same address on the request ceiling, which a claim counts on: ${claiming}`)
}

main().catch((error: unknown) => {
  // viem's full message can carry the RPC address, which may hold a key, so only its short form is printed.
  const short = error instanceof Error ? (error as { shortMessage?: string }).shortMessage : undefined
  console.error(`prove-send stopped: ${short ?? (error instanceof Error ? error.message : String(error))}`)
  process.exitCode = 1
})
