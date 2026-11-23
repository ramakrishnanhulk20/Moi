// Proves the relayer's limits, relayed declines and the daily refund keeper live on Base Sepolia with the real
// Upstash store. Each send reserves its worst case in the day spend and settles it to the receipt, so the day
// spend at the end equals the receipts' cost, and the relayer's last send is on record by nonce and hash.
// The relayer's nonce, last send, day spend, lock and the keeper's cursor use the production keys, so the
// shared nonce stays the truth; the decline rate-limit buckets go under a test prefix that is deleted at the
// end, with the decline route's creation-block cache. Case h points both at an RPC that answers for another
// chain and shows them refuse. It reads SEPOLIA_DEPLOYER_KEY (the gift sender), SEPOLIA_APPROVER_KEY, SEPOLIA_RELAYER_KEY and the store
// settings from the project .env, in memory only, and prints addresses, hashes, codes and amounts, never a key
// or token. Run: npm run prove:keeper
import { randomBytes } from 'node:crypto'
import { Redis } from '@upstash/redis'
import {
  createWalletClient,
  erc20Abi,
  formatEther,
  formatUnits,
  http,
  isAddressEqual,
  parseEventLogs,
  zeroAddress,
  type Address,
  type Hash,
  type Hex,
  type TransactionReceipt,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { z } from 'zod'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import { BASE_MAINNET_CHAIN_ID } from '../src/aero.ts'
import { assertChainId, chainFor, makePublicClient } from '../src/chain.ts'
import { handleDeclineRequest, type DeclineDeps, type DeclineLogLine, type DeclineResult } from '../src/decline.ts'
import { loadSepoliaDeployment } from '../src/deployment.ts'
import { moiDomain, moiTypes } from '../src/eip712.ts'
import { loadEnv, loadMainnetReadEnv, loadStoreEnv, type StoreEnv } from '../src/env.ts'
import type { GateNetwork } from '../src/gate.ts'
import { BASE_SEPOLIA_CHAIN_ID } from '../src/gateTokens.ts'
import { runKeeper, type KeeperDeps, type KeeperLogLine, type KeeperRun } from '../src/keeper.ts'
import { makeLimiters } from '../src/ratelimit.ts'
import {
  makeRelayerWalletClient,
  relayerLimits,
  settleRelayerNonce,
  utcDay,
  type RelayerDeps,
  type RelayerLogLine,
} from '../src/relayer.ts'
import {
  makeStore,
  readDaySpend,
  readBelowFloor,
  readRelayerLastSend,
  readRelayerNonce,
  readUnsettledMark,
  writeRelayerNonce,
  writeUnsettledMark,
} from '../src/store.ts'
import { GiftState, readGift, type Gift } from '../src/vault.ts'
import { readProjectEnv } from './project-env.ts'

const SEPOLIA = BASE_SEPOLIA_CHAIN_ID
const EXPLORER = 'https://base-sepolia.blockscout.com/tx/'
const REHEARSAL_GIFT = 6n
const FRESH_GIFT = 1_000_000n
// One raw unit of MOISTc is worth a tiny fraction of a cent, far below the $0.50 a slot we pay gas for.
const DUST_GIFT = 1n
const FRESH_LIFETIME_SECONDS = 7_200n
const SPEND_CAP_WEI = 4_000_000_000_000_000n
const RECEIPT_TIMEOUT_MS = 120_000
// A documentation address (RFC 5737), standing in for the address the hosting platform reports.
const CLIENT_IP = '192.0.2.44'
// Far below the 1,000,000 wei priority fee alone, so no fee movement during the run can let a send through.
const CEILING_BELOW_TODAY = 1_000n

let failures = 0
function check(ok: boolean, what: string): void {
  console.log(`  ${ok ? 'ok' : 'FAIL'}: ${what}`)
  if (!ok) failures += 1
}

const moistc = (raw: bigint) => `${raw} raw (${formatUnits(raw, 8)} MOISTc)`
const feeOf = (r: TransactionReceipt) => r.gasUsed * r.effectiveGasPrice + ((r as { l1Fee?: bigint | null }).l1Fee ?? 0n)
const describeDecline = (r: DeclineResult) => (r.kind === 'relayed' ? `relayed ${EXPLORER}${r.hash}` : `refused '${r.code}'`)

function describeRun(run: KeeperRun): string {
  if (!run.ran) return `did not run: ${run.reason}`
  const refunded = run.refunded.map((r) => `${r.giftId}`).join(', ') || 'none'
  const skipped = run.skipped.map((s) => `${s.giftId} ${s.reason}`).join(', ') || 'none'
  return (
    `nonce ${run.nonce}; scanned ${run.scanned}, valuations ${run.valuations}; refunded ${refunded}; skipped ${skipped}; ` +
    `cursor ${run.cursorBefore} to ${run.cursorAfter}${run.stopped === undefined ? '' : `; stopped ${run.stopped}`}`
  )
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

// Only this script lists and deletes keys, and only under its own test prefix.
async function sweep(admin: Redis, prefix: string): Promise<{ deleted: number; left: number }> {
  if (!prefix.startsWith('moi:test:')) throw new Error('Only a test prefix may be swept.')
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
  console.log('Moi relayer limits, relayed declines and the refund keeper on Base Sepolia, with the real store')
  const source = readProjectEnv()
  const env = loadEnv(source)
  const mainnetEnv = loadMainnetReadEnv(source)
  const storeEnv = loadStoreEnv(source)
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
  const relayerWallet = makeRelayerWalletClient('base-sepolia', env.BASE_SEPOLIA_RPC, env.SEPOLIA_RELAYER_KEY)
  const relayer = relayerWallet.account.address

  const store = makeStore(storeEnv)
  const runId = randomBytes(6).toString('hex')
  const testPrefix = `moi:test:keeper-${runId}:`
  const testStore = makeStore(storeEnv, { prefix: testPrefix })
  const admin = adminRedis(storeEnv)

  const relayerLogs: RelayerLogLine[] = []
  const keeperLogs: KeeperLogLine[] = []
  const declineLogs: DeclineLogLine[] = []
  const relayerFor = (limitsEnv: typeof env): GateNetwork['relayer'] => ({
    client: sepolia,
    walletClient: relayerWallet,
    store,
    limits: relayerLimits(limitsEnv),
    log: (line) => {
      relayerLogs.push(line)
      console.log(`    relayer log: ${JSON.stringify(line)}`)
    },
  })
  const relayerDeps: RelayerDeps = { ...relayerFor(env), chainId: SEPOLIA, vault }
  const keeperDeps: KeeperDeps = {
    networks: { [SEPOLIA]: { vault, deployBlock, client: sepolia, relayer: relayerFor(env) } },
    mainnetClient: mainnet,
    store,
    log: (line) => {
      keeperLogs.push(line)
      console.log(`    keeper log: ${JSON.stringify(line)}`)
    },
  }
  const limiters = makeLimiters(testStore, new Map())
  const declineWith = (limitsEnv: typeof env): DeclineDeps => ({
    networks: { [SEPOLIA]: { vault, deployBlock, client: sepolia, relayer: relayerFor(limitsEnv) } },
    mainnetClient: mainnet,
    store: testStore,
    limiters,
    log: (line) => {
      declineLogs.push(line)
      console.log(`    decline log: ${JSON.stringify(line)}`)
    },
  })
  const decline = (input: unknown, limitsEnv = env) => handleDeclineRequest(declineWith(limitsEnv), input, { clientIp: CLIENT_IP })

  const receipts: TransactionReceipt[] = []
  async function waitForBlock(target: bigint): Promise<void> {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if ((await sepolia.getBlockNumber()) >= target) return
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    throw new Error(`The RPC never reached block ${target}.`)
  }
  async function receiptOf(hash: Hash): Promise<TransactionReceipt> {
    const receipt = await sepolia.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS })
    receipts.push(receipt)
    await waitForBlock(receipt.blockNumber)
    return receipt
  }
  async function mined(hash: Hash, label: string): Promise<TransactionReceipt> {
    const receipt = await receiptOf(hash)
    console.log(`  ${label}: ${EXPLORER}${hash}`)
    if (receipt.status !== 'success') throw new Error(`${label} reverted: ${EXPLORER}${hash}`)
    return receipt
  }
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
  const owedInMoistc = (blockNumber?: bigint) =>
    sepolia.readContract({ address: vault, abi: giftVaultAbi, functionName: 'liabilities', args: [token], blockNumber })
  const pendingNonce = async () => BigInt(await sepolia.getTransactionCount({ address: relayer, blockTag: 'pending' }))
  const balanceOf = (asset: Address, account: Address, blockNumber?: bigint) =>
    sepolia.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [account], blockNumber })
  const signDecline = (key: PrivateKeyAccount, giftId: bigint) =>
    key.signTypedData({ domain, types: moiTypes, primaryType: 'Decline', message: { giftId } })
  const declineInput = async (giftId: bigint, key: PrivateKeyAccount) => {
    const keySignature = await signDecline(key, giftId)
    signatures.push(keySignature)
    return { chainId: SEPOLIA, giftId: giftId.toString(), keySignature }
  }

  // Every gift at the latest block, read independently of the keeper.
  async function allGifts(): Promise<{ next: bigint; time: bigint; gifts: Array<{ giftId: bigint; gift: Gift }> }> {
    const block = await sepolia.getBlock()
    const next = await sepolia.readContract({ address: vault, abi: giftVaultAbi, functionName: 'nextGiftId', blockNumber: block.number })
    const ids = Array.from({ length: Number(next) - 1 }, (_, i) => BigInt(i + 1))
    const gifts = await sepolia.multicall({
      contracts: ids.map((id) => ({ address: vault, abi: giftVaultAbi, functionName: 'getGift', args: [id] }) as const),
      blockNumber: block.number,
      allowFailure: false,
    })
    return { next, time: block.timestamp, gifts: ids.map((giftId, i) => ({ giftId, gift: gifts[i] as Gift })) }
  }
  const dueGifts = async () => {
    const { time, gifts } = await allGifts()
    return gifts.filter(({ gift }) => gift.state === GiftState.Open && gift.expiry <= time)
  }

  // A vault event in the receipt for this gift and party, read straight from the logs.
  function eventIn(receipt: TransactionReceipt, eventName: 'GiftRefunded' | 'GiftDeclined', giftId: bigint, party: Address) {
    return parseEventLogs({ abi: giftVaultAbi, eventName, logs: receipt.logs }).find(
      (l) => isAddressEqual(l.address, vault) && l.args.giftId === giftId && isAddressEqual(l.args.sender, party),
    )
  }

  const start = await sepolia.getBlock()
  const dayAtStart = utcDay(start.timestamp)
  const [deployerEthStart, relayerEthStart, deployerMoistc, storeNonceStart, chainNonceStart, spentStart, owedStart] = await Promise.all([
    sepolia.getBalance({ address: deployer.address, blockNumber: start.number }),
    sepolia.getBalance({ address: relayer, blockNumber: start.number }),
    balanceOf(token, deployer.address, start.number),
    readRelayerNonce(store, SEPOLIA, relayer),
    pendingNonce(),
    readDaySpend(store, SEPOLIA, dayAtStart),
    owedInMoistc(start.number),
  ])
  console.log('\nPreflight (nothing is sent unless every line holds)')
  console.log(`  Base Sepolia block ${start.number}, time ${start.timestamp} (${new Date(Number(start.timestamp) * 1000).toISOString()})`)
  console.log(`  vault ${vault}, MOISTc ${token}; relayer ${relayer} (${formatEther(relayerEthStart)} ETH)`)
  console.log(`  deployer ${deployer.address}: ${formatEther(deployerEthStart)} ETH, ${moistc(deployerMoistc)}`)
  console.log(`  the vault owes ${moistc(owedStart)} in MOISTc`)
  console.log(`  relayer nonce: chain pending ${chainNonceStart}, store ${String(storeNonceStart)}; day ${dayAtStart} spend ${String(spentStart)} wei`)
  console.log(`  limits from the environment: ceiling ${env.RELAYER_MAX_FEE_PER_GAS_WEI} wei, daily cap ${env.RELAYER_DAILY_CAP_WEI} wei`)
  const preflight: Array<[boolean, string]> = [
    [deployerEthStart > 0n && relayerEthStart > 0n, 'the deployer and the relayer hold test ETH'],
    [deployerMoistc >= 3n * FRESH_GIFT + DUST_GIFT, 'the deployer holds the MOISTc the four fresh gifts need'],
    [storeNonceStart !== 'store_unavailable' && spentStart !== 'store_unavailable', 'the store answers'],
  ]
  for (const [ok, what] of preflight) {
    if (!ok) throw new Error(`Preflight failed: ${what}. Nothing was sent.`)
  }

  const relayerSends: TransactionReceipt[] = []
  let refundedMoistc = 0n
  const made: Array<{ giftId: bigint; claimKey: PrivateKeyAccount; secret: Hex; label: string }> = []
  const signatures: Hex[] = []
  try {
    console.log(`\na. runKeeper once: rehearsal gift ${REHEARSAL_GIFT} and every other expired open gift`)
    const due = await dueGifts()
    const rehearsal = await readGift(sepolia, vault, REHEARSAL_GIFT)
    console.log(`  expired and still open before the run: ${due.map((d) => d.giftId).join(', ') || 'none'}`)
    console.log(
      `  gift ${REHEARSAL_GIFT}: state ${rehearsal.state}, expiry ${rehearsal.expiry}, sender ${rehearsal.sender}, ` +
        `${moistc(rehearsal.amountPerSlot)} x ${rehearsal.slots - rehearsal.claimed} unclaimed`,
    )
    // Gift 6 can be refunded only once: a later run of this proof finds it Refunded and checks it is not paid again.
    const rehearsalDue = due.some((d) => d.giftId === REHEARSAL_GIFT)
    if (rehearsalDue) check(true, `gift ${REHEARSAL_GIFT} is open and expired before the run`)
    else check(rehearsal.state === GiftState.Refunded, `gift ${REHEARSAL_GIFT} was already refunded by an earlier run`)
    const runA = await runKeeper(keeperDeps, { chainId: SEPOLIA })
    console.log(`  runKeeper: ${describeRun(runA)}`)
    check(runA.ran && runA.stopped === undefined, 'the run ran to the end')
    if (runA.ran) {
      for (const { giftId, hash } of runA.refunded) {
        const receipt = await receiptOf(hash)
        relayerSends.push(receipt)
        const before = due.find((d) => d.giftId === giftId)?.gift ?? (await readGift(sepolia, vault, giftId))
        const owed = before.amountPerSlot * BigInt(before.slots - before.claimed)
        const event = eventIn(receipt, 'GiftRefunded', giftId, before.sender)
        const [had, has, after] = await Promise.all([
          balanceOf(before.token, before.sender, receipt.blockNumber - 1n),
          balanceOf(before.token, before.sender, receipt.blockNumber),
          readGift(sepolia, vault, giftId),
        ])
        console.log(`  refund of gift ${giftId}: ${EXPLORER}${hash}`)
        console.log(`    GiftRefunded: sender ${event?.args.sender}, amount ${event?.args.amount}; sender balance ${had} to ${has}`)
        check(event !== undefined && event.args.amount === owed, `GiftRefunded names gift ${giftId}, its sender and ${owed} raw`)
        check(has - had === owed && after.state === GiftState.Refunded, `the tokens are back with the sender and gift ${giftId} reads Refunded`)
        check(isAddressEqual(receipt.from, relayer), 'the refund was sent by the relayer')
        if (isAddressEqual(before.token, token)) refundedMoistc += owed
      }
      check(
        runA.refunded.some((r) => r.giftId === REHEARSAL_GIFT) === rehearsalDue,
        rehearsalDue ? `gift ${REHEARSAL_GIFT} was refunded by this run` : `gift ${REHEARSAL_GIFT} was not refunded again`,
      )
      const handled = new Set([...runA.refunded.map((r) => r.giftId), ...runA.skipped.map((s) => s.giftId)])
      check(due.every((d) => handled.has(d.giftId)), 'every expired open gift was refunded or listed as skipped with its reason')
      // The cursor must stand at the first gift from where it started that is still Open and not in the
      // below-floor set, worked out here from the chain and the store, not from the keeper's own answer.
      const after = await allGifts()
      const open = after.gifts.filter(({ giftId, gift }) => giftId >= runA.cursorBefore && gift.state === GiftState.Open)
      const known = await readBelowFloor(store, { chainId: SEPOLIA, vault }, open.slice(0, 500).map((g) => g.giftId))
      if (known === 'store_unavailable') throw new Error('The store did not answer for the below-floor set.')
      const expected = open.find((_, i) => known[i] !== true)?.giftId ?? after.next
      console.log(`  first gift still open and not left to its sender: ${expected}`)
      check(runA.cursorAfter === expected, `the cursor moved from ${runA.cursorBefore} to ${runA.cursorAfter}, that gift`)
    }

    console.log('\nb. runKeeper again')
    const nonceBeforeB = await pendingNonce()
    const runB = await runKeeper(keeperDeps, { chainId: SEPOLIA })
    console.log(`  runKeeper: ${describeRun(runB)}`)
    check(runB.ran && runB.refunded.length === 0, 'nothing is refunded the second time')
    check((await pendingNonce()) === nonceBeforeB, 'the relayer sent nothing')

    console.log('\nc. two runKeeper calls at once')
    const both = await Promise.all([runKeeper(keeperDeps, { chainId: SEPOLIA }), runKeeper(keeperDeps, { chainId: SEPOLIA })])
    both.forEach((run, i) => console.log(`  call ${i + 1}: ${describeRun(run)}`))
    check(
      both.filter((run) => run.ran).length === 1 && both.some((run) => !run.ran && run.reason === 'busy'),
      'one runs and one answers busy',
    )

    console.log('\nd. Relayed declines: four fresh one-slot gifts from the deployer')
    const approveCall = await sepolia.simulateContract({
      address: token,
      abi: erc20Abi,
      functionName: 'approve',
      args: [vault, 3n * FRESH_GIFT + DUST_GIFT],
      account: deployer,
    })
    await deployerIdle()
    await mined(await deployerWallet.writeContract(approveCall.request), `approve the vault for ${moistc(3n * FRESH_GIFT + DUST_GIFT)}`)
    for (const label of ['gift D', 'gift G', 'gift H', 'gift J']) {
      const amountPerSlot = label === 'gift J' ? DUST_GIFT : FRESH_GIFT
      const secret = generatePrivateKey()
      const claimKey = privateKeyToAccount(secret)
      const opensAt = (await sepolia.getBlock()).timestamp
      const keyProof = await claimKey.signTypedData({ domain, types: moiTypes, primaryType: 'KeyProof', message: { sender: deployer.address } })
      const call = await sepolia.simulateContract({
        address: vault,
        abi: giftVaultAbi,
        functionName: 'createGift',
        args: [
          {
            token,
            amountPerSlot,
            slots: 1,
            claimKey: claimKey.address,
            opensAt,
            expiry: opensAt + FRESH_LIFETIME_SECONDS,
            gateToken: zeroAddress,
            gateMin: 0n,
            sealedNote: '0x',
          },
          keyProof,
        ],
        account: deployer,
      })
      await deployerIdle()
      const receipt = await mined(await deployerWallet.writeContract(call.request), `createGift ${label}, ${moistc(amountPerSlot)}`)
      const created = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftCreated', logs: receipt.logs }).find(
        (l) => isAddressEqual(l.address, vault) && isAddressEqual(l.args.claimKey, claimKey.address),
      )
      if (created === undefined) throw new Error(`createGift ${label} emitted no GiftCreated from the vault.`)
      made.push({ giftId: created.args.giftId, claimKey, secret, label })
      console.log(`    ${label} is gift id ${created.args.giftId}`)
    }
    const [giftD, giftG, giftH, giftJ] = made as [(typeof made)[0], (typeof made)[0], (typeof made)[0], (typeof made)[0]]

    async function checkDeclined(result: DeclineResult, g: (typeof made)[0]): Promise<void> {
      if (result.kind !== 'relayed') {
        check(false, `${g.label} was relayed`)
        return
      }
      const receipt = await receiptOf(result.hash)
      relayerSends.push(receipt)
      const event = eventIn(receipt, 'GiftDeclined', g.giftId, deployer.address)
      const [had, has, after] = await Promise.all([
        balanceOf(token, deployer.address, receipt.blockNumber - 1n),
        balanceOf(token, deployer.address, receipt.blockNumber),
        readGift(sepolia, vault, g.giftId),
      ])
      console.log(`    GiftDeclined: gift ${event?.args.giftId}, sender ${event?.args.sender}, amount ${event?.args.amount}; sender MOISTc ${had} to ${has}`)
      check(event !== undefined && event.args.amount === FRESH_GIFT, `GiftDeclined names ${g.label}, the deployer and 0.01 MOISTc`)
      check(has - had === FRESH_GIFT && after.state === GiftState.Declined, `the tokens are back with the sender and ${g.label} reads Declined`)
      check(isAddressEqual(receipt.from, relayer), 'the decline was sent by the relayer')
    }

    const inputD = await declineInput(giftD.giftId, giftD.claimKey)
    const d1 = await decline(inputD)
    console.log(`  ${giftD.label} declined with its claim key's signature: ${describeDecline(d1)}`)
    await checkDeclined(d1, giftD)
    const nonceAfterD = await pendingNonce()
    const d2 = await decline(inputD)
    console.log(`  the same request again: ${describeDecline(d2)}`)
    check(d2.kind === 'refused' && d2.code === 'gift_not_open', "refused 'gift_not_open'")
    const wrongKey = privateKeyToAccount(generatePrivateKey())
    const d3 = await decline(await declineInput(giftG.giftId, wrongKey))
    console.log(`  ${giftG.label} declined with a signature by another key ${wrongKey.address}: ${describeDecline(d3)}`)
    check(d3.kind === 'refused' && d3.code === 'bad_key_signature', "refused 'bad_key_signature'")
    check((await pendingNonce()) === nonceAfterD, 'the relayer sent nothing for either refusal')

    const dust = await decline(await declineInput(giftJ.giftId, giftJ.claimKey))
    console.log(`  ${giftJ.label}, 1 raw unit, declined with its claim key's signature: ${describeDecline(dust)}`)
    check(dust.kind === 'refused' && dust.code === 'gas_not_sponsored', "refused 'gas_not_sponsored': under $0.50 a slot")
    check((await pendingNonce()) === nonceAfterD, 'the relayer sent nothing')
    const ownDecline = await sepolia.simulateContract({
      address: vault,
      abi: giftVaultAbi,
      functionName: 'decline',
      args: [giftJ.giftId, await signDecline(giftJ.claimKey, giftJ.giftId)],
      account: deployer,
    })
    await deployerIdle()
    const ownReceipt = await mined(await deployerWallet.writeContract(ownDecline.request), `${giftJ.label} declined by the deployer's own wallet`)
    const ownEvent = eventIn(ownReceipt, 'GiftDeclined', giftJ.giftId, deployer.address)
    check(
      ownEvent?.args.amount === DUST_GIFT && (await readGift(sepolia, vault, giftJ.giftId)).state === GiftState.Declined,
      `the claim key's own decline, sent by the deployer, returned the 1 raw unit and ${giftJ.label} reads Declined`,
    )

    const inputG = await declineInput(giftG.giftId, giftG.claimKey)
    const fees = await sepolia.estimateFeesPerGas()
    console.log(`\ne. The gas ceiling below today's fee (estimate now ${fees.maxFeePerGas} wei a gas)`)
    const nonceBeforeE = await pendingNonce()
    const storeBeforeE = await readRelayerNonce(store, SEPOLIA, relayer)
    const lowCeiling = loadEnv({ ...source, RELAYER_MAX_FEE_PER_GAS_WEI: CEILING_BELOW_TODAY.toString() })
    const e = await decline(inputG, lowCeiling)
    console.log(`  ${giftG.label}, a copy of the env with RELAYER_MAX_FEE_PER_GAS_WEI=${CEILING_BELOW_TODAY}: ${describeDecline(e)}`)
    check(e.kind === 'refused' && e.code === 'relay_failed:gas_price_ceiling', "refused 'relay_failed:gas_price_ceiling'")
    const [nonceAfterE, storeAfterE] = [await pendingNonce(), await readRelayerNonce(store, SEPOLIA, relayer)]
    check(nonceAfterE === nonceBeforeE && storeAfterE === storeBeforeE, `nothing sent: relayer nonce ${nonceAfterE}, store ${String(storeAfterE)}`)

    const today = utcDay((await sepolia.getBlock()).timestamp)
    const spentToday = await readDaySpend(store, SEPOLIA, today)
    if (spentToday === 'store_unavailable') throw new Error('The store did not answer for the day spend.')
    const lowCap = spentToday > 1n ? spentToday - 1n : 1n
    console.log(`\nf. The daily cap below today's spend (${today}: ${spentToday} wei counted)`)
    const f = await decline(inputG, loadEnv({ ...source, RELAYER_DAILY_CAP_WEI: lowCap.toString() }))
    console.log(`  ${giftG.label}, a copy of the env with RELAYER_DAILY_CAP_WEI=${lowCap}: ${describeDecline(f)}`)
    check(f.kind === 'refused' && f.code === 'relay_failed:daily_cap', "refused 'relay_failed:daily_cap'")
    check((await pendingNonce()) === nonceAfterE, 'nothing sent')

    console.log('\ng. A store nonce one above the chain')
    const chainNonce = await pendingNonce()
    if ((await writeRelayerNonce(store, SEPOLIA, relayer, chainNonce + 1n)) !== 'written') throw new Error('The store did not take the nonce.')
    console.log(`  store nonce set to ${chainNonce + 1n}, chain pending ${chainNonce}`)
    const g1 = await decline(inputG)
    console.log(`  ${giftG.label}: ${describeDecline(g1)}`)
    check(g1.kind === 'refused' && g1.code === 'relay_failed:relayer_unsettled', "refused 'relay_failed:relayer_unsettled'")
    const mark = await readUnsettledMark(store, SEPOLIA, relayer)
    console.log(`  unsettled mark: ${typeof mark === 'object' ? `nonce ${mark.nonce} first seen at block time ${mark.since}` : String(mark)}`)
    check(typeof mark === 'object' && mark.nonce === chainNonce + 1n, 'the relayer started the clock in chain time')
    check((await pendingNonce()) === chainNonce, 'nothing sent')
    const settled = await settleRelayerNonce(relayerDeps, { waitSeconds: 0n })
    console.log(`  settleRelayerNonce with the wait shortened to 0 s (test-only option): ${JSON.stringify(settled, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`)
    check(settled.kind === 'reset', "settleRelayerNonce answers 'reset'")
    check((await readRelayerNonce(store, SEPOLIA, relayer)) === chainNonce, `the store nonce is back to ${chainNonce}`)
    const g2 = await decline(inputG)
    console.log(`  ${giftG.label} again: ${describeDecline(g2)}`)
    await checkDeclined(g2, giftG)

    console.log('\n   The first relay after a 10-minute wait settles the nonce itself, under the same lock')
    const chainNonceH = await pendingNonce()
    const nowH = (await sepolia.getBlock()).timestamp
    const resetsBefore = relayerLogs.filter((l) => l.event === 'relayer_nonce_reset').length
    if ((await writeRelayerNonce(store, SEPOLIA, relayer, chainNonceH + 1n)) !== 'written') throw new Error('The store did not take the nonce.')
    if ((await writeUnsettledMark(store, SEPOLIA, relayer, { nonce: chainNonceH + 1n, since: nowH - 601n })) !== 'written') {
      throw new Error('The store did not take the mark.')
    }
    console.log(`  store nonce ${chainNonceH + 1n}, chain pending ${chainNonceH}, first seen 601 s of chain time ago`)
    const g3 = await decline(await declineInput(giftH.giftId, giftH.claimKey))
    console.log(`  ${giftH.label}: ${describeDecline(g3)}`)
    await checkDeclined(g3, giftH)
    check(relayerLogs.filter((l) => l.event === 'relayer_nonce_reset').length === resetsBefore + 1, 'the relay logged one nonce reset and went on')

    console.log('\nh. A reader set up for Base Sepolia whose RPC is in fact Base mainnet')
    const misrouted = { [SEPOLIA]: { vault, deployBlock, client: makePublicClient('base-sepolia', mainnetEnv.BASE_MAINNET_RPC), relayer: relayerFor(env) } }
    const nonceBeforeMisrouted = await pendingNonce()
    let keeperAnswer: string
    try {
      keeperAnswer = `ran: ${describeRun(await runKeeper({ ...keeperDeps, networks: misrouted }, { chainId: SEPOLIA }))}`
    } catch (error) {
      keeperAnswer = `threw: ${error instanceof Error ? error.message : String(error)}`
    }
    console.log(`  runKeeper: ${keeperAnswer}`)
    check(keeperAnswer.startsWith('threw:') && keeperAnswer.includes('chain id 8453'), 'the keeper stops before its lock, its cursor or any gift read')
    const misroutedDecline = await handleDeclineRequest({ ...declineWith(env), networks: misrouted }, await declineInput(giftD.giftId, giftD.claimKey), {
      clientIp: CLIENT_IP,
    })
    console.log(`  decline of ${giftD.label}: ${describeDecline(misroutedDecline)}`)
    check(misroutedDecline.kind === 'refused' && misroutedDecline.code === 'chain_unavailable', "the decline is refused 'chain_unavailable'")
    check((await pendingNonce()) === nonceBeforeMisrouted, 'the relayer sent nothing')
  } finally {
    console.log('\nCleanup')
    for (const g of made) {
      if ((await readGift(sepolia, vault, g.giftId)).state !== GiftState.Open) continue
      const signature = await signDecline(g.claimKey, g.giftId)
      const call = await sepolia.simulateContract({
        address: vault,
        abi: giftVaultAbi,
        functionName: 'decline',
        args: [g.giftId, signature],
        account: deployer,
      })
      await deployerIdle()
      await mined(await deployerWallet.writeContract(call.request), `decline ${g.label} from the deployer`)
    }
    const states = await Promise.all(made.map(async (g) => (await readGift(sepolia, vault, g.giftId)).state))
    check(states.every((state) => state !== GiftState.Open), 'no fresh gift is left open')
    const { deleted, left } = await sweep(admin, testPrefix)
    console.log(`  deleted ${deleted} test key(s) under ${testPrefix}`)
    check(left === 0, `a final scan for ${testPrefix}* finds ${left} key(s)`)
  }

  const owedEnd = await owedInMoistc()
  console.log(`\nThe vault owes ${moistc(owedEnd)} in MOISTc, ${moistc(owedStart)} before the run less ${moistc(refundedMoistc)} refunded`)
  check(owedEnd === owedStart - refundedMoistc, 'nothing this run created is left owed')

  console.log('\nThe relayer nonce and the day spend in the store')
  const [storeNonceEnd, chainNonceEnd, markEnd] = await Promise.all([
    readRelayerNonce(store, SEPOLIA, relayer),
    pendingNonce(),
    readUnsettledMark(store, SEPOLIA, relayer),
  ])
  console.log(`  store nonce ${String(storeNonceEnd)}, chain pending ${chainNonceEnd}, unsettled mark ${String(markEnd)}`)
  check(storeNonceEnd === chainNonceEnd && markEnd === undefined, 'the store nonce is left equal to the chain, with no mark')
  const lastSend = await readRelayerLastSend(store, SEPOLIA, relayer)
  const lastOwn = relayerSends.at(-1)?.transactionHash.toLowerCase()
  console.log(`  last send on record: ${typeof lastSend === 'object' ? `nonce ${lastSend.nonce}, ${EXPLORER}${lastSend.hash}` : String(lastSend)}`)
  check(
    typeof lastSend === 'object' && lastSend.nonce === chainNonceEnd - 1n && lastSend.hash === lastOwn,
    "the last send on record is this run's last relayer transaction, at the nonce before the chain's pending one",
  )
  const relayerCost = relayerSends.reduce((sum, r) => sum + feeOf(r), 0n)
  const dayAtEnd = utcDay((await sepolia.getBlock()).timestamp)
  const spentEndStart = await readDaySpend(store, SEPOLIA, dayAtStart)
  const spentEndOther = dayAtEnd === dayAtStart ? 0n : await readDaySpend(store, SEPOLIA, dayAtEnd)
  if (typeof spentEndStart !== 'bigint' || typeof spentEndOther !== 'bigint' || typeof spentStart !== 'bigint') {
    throw new Error('The store did not answer for the day spend.')
  }
  const counted = spentEndStart - spentStart + spentEndOther
  console.log(
    `  day spend grew by ${counted} wei; this run's ${relayerSends.length} relayer receipts cost ${relayerCost} wei ` +
      '(gas used times price plus l1Fee)',
  )
  check(counted === relayerCost, 'the counter grew by exactly the real cost in the receipts, L1 fee included')

  console.log('\nThe logs')
  const written = JSON.stringify([...relayerLogs, ...keeperLogs, ...declineLogs]).toLowerCase()
  const secrets = [
    env.SEPOLIA_APPROVER_KEY.slice(2),
    env.SEPOLIA_RELAYER_KEY.slice(2),
    deployerKey.data.slice(2),
    storeEnv.UPSTASH_REDIS_REST_TOKEN,
    ...made.map((g) => g.secret.slice(2)),
    ...signatures.map((signature) => signature.slice(2)),
  ]
  check(secrets.every((secret) => !written.includes(secret.toLowerCase())), 'no key, token, claim key or signature in any log line')

  console.log('\nTest ETH spent')
  const lastBlock = receipts.reduce((max, r) => (r.blockNumber > max ? r.blockNumber : max), start.number)
  const byReceipts = receipts.reduce((sum, r) => sum + feeOf(r), 0n)
  const [deployerEthEnd, relayerEthEnd] = await Promise.all([
    sepolia.getBalance({ address: deployer.address, blockNumber: lastBlock }),
    sepolia.getBalance({ address: relayer, blockNumber: lastBlock }),
  ])
  const outOfOurWallets = deployerEthStart - deployerEthEnd + (relayerEthStart - relayerEthEnd)
  for (const r of receipts) {
    const from = isAddressEqual(r.from, relayer) ? 'relayer' : 'deployer'
    console.log(`  ${EXPLORER}${r.transactionHash}: ${from}, gas ${r.gasUsed}, ${formatEther(feeOf(r))} ETH`)
  }
  console.log(`  ${receipts.length} transactions, ${formatEther(byReceipts)} ETH in fees; ${formatEther(outOfOurWallets)} ETH left the two wallets`)
  // Other proofs may send from the same two wallets while this one runs. Their nonces over this run's blocks
  // say whether anything but this run's own transactions left them.
  const sentBy = async (address: Address) =>
    (await sepolia.getTransactionCount({ address, blockNumber: lastBlock })) -
    (await sepolia.getTransactionCount({ address, blockNumber: start.number }))
  const [deployerSent, relayerSent] = await Promise.all([sentBy(deployer.address), sentBy(relayer)])
  const othersSent = deployerSent + relayerSent - receipts.length
  console.log(`  the deployer sent ${deployerSent} and the relayer ${relayerSent} transactions in these blocks; ${receipts.length} were this run's`)
  if (othersSent === 0) {
    check(outOfOurWallets === byReceipts, 'every wei that left is a fee in a receipt')
  } else {
    console.log(`  ${othersSent} transaction(s) from another sender spent from these wallets too, so only the lower bound holds`)
    check(othersSent > 0 && outOfOurWallets >= byReceipts, "at least this run's fees left the wallets")
  }
  check(outOfOurWallets < SPEND_CAP_WEI, 'spend stays under the 0.004 test ETH cap')

  if (failures > 0) {
    console.log(`\nprove-keeper: ${failures} check(s) failed.`)
    process.exitCode = 1
    return
  }
  console.log('\nprove-keeper: every case matched.')
}

main().catch((error: unknown) => {
  const short = error instanceof Error ? (error as { shortMessage?: string }).shortMessage : undefined
  console.error(`prove-keeper: ${short ?? (error instanceof Error ? error.message : String(error))}`)
  process.exitCode = 1
})
