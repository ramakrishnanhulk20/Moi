// Proves the claim gate's reads against the live networks: Coinbase's country stamp on Base mainnet, the creation block
// of real Sepolia gifts, gift values and caps priced on mainnet, and a holders-only drop on Base Sepolia that
// pays a holder, refuses a non-holder and refuses a gate the server does not trust. It reads
// SEPOLIA_DEPLOYER_KEY, SEPOLIA_APPROVER_KEY, SEPOLIA_RELAYER_KEY and the store settings from the project .env,
// in memory only. The relay runs under the relayer lock with the production store keys. It prints addresses,
// hashes and amounts, never a key. Run: npm run prove:gate-reads
import { readFileSync } from 'node:fs'
import {
  createWalletClient,
  erc20Abi,
  formatEther,
  formatUnits,
  http,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  type Address,
  type Hash,
  type Hex,
  type TransactionReceipt,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { z } from 'zod'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import { BASE_MAINNET_CHAIN_ID } from '../src/aero.ts'
import { decideApproval, type ApprovalDecision } from '../src/approver.ts'
import { assertChainId, chainFor, makePublicClient } from '../src/chain.ts'
import { loadSepoliaDeployment, sepoliaRecordPath } from '../src/deployment.ts'
import { moiDomain, moiTypes } from '../src/eip712.ts'
import { loadEnv, loadMainnetReadEnv, loadStoreEnv } from '../src/env.ts'
import { BASE_SEPOLIA_CHAIN_ID, SEPOLIA_TEST_TOKENS } from '../src/gateTokens.ts'
import { readGiftPrice } from '../src/price.ts'
import { makeRelayerWalletClient, relayClaim, relayerLimits, withRelayerLock, type RelayerDeps } from '../src/relayer.ts'
import { readCountryStamp, stampDecision } from '../src/stamp.ts'
import { LAUNCH_STOCKS, type Stock } from '../src/stocks.ts'
import { makeStore } from '../src/store.ts'
import { capsDecision, giftCreationBlock, giftValue, type GiftValue } from '../src/value.ts'
import { GiftState, readApprover, readGift } from '../src/vault.ts'
import { readProjectEnv } from './project-env.ts'

const EXPLORER = 'https://base-sepolia.blockscout.com/tx/'
// An address a live read found carrying a US stamp on 15 November 2026.
const STAMPED: Address = '0xcC69d9C9202baa086AB3943AE8d3eDCAE689c3e0'
// One fixed Base mainnet block, read on 18 November 2026, so the made-up gifts price the same on every run.
const PRICE_BLOCK = 59_084_000n
// Independent source for the search: the createGift transactions of gifts 45 and 46, from the run logs.
const KNOWN_CREATES: ReadonlyArray<readonly [bigint, Hash]> = [
  [45n, '0x08b8b5e8b2c54c79919c26f2c2785095915c5337a3f4aa7134bf0e584eebcb62'],
  [46n, '0x63f613eb1ceba82ab9a8cfbea16c0664b7ab3bf5b2a6f4be601bd70178e1d528'],
]
const HUNDRED_USD8 = 10_000_000_000n
const ONE_TOKEN = 100_000_000n
const DROP_PER_SLOT = 1_000_000n
const DROP_SLOTS = 2
const GATE_MINT = 100_000_000n
const DROP_LIFETIME_SECONDS = 7_200n
const SPEND_CAP_WEI = 3_000_000_000_000_000n
const RECEIPT_TIMEOUT_MS = 120_000
const DEPLOYER_IDLE_TRIES = 60
const DEPLOYER_IDLE_WAIT_MS = 5_000
const mintAbi = parseAbi(['function mint(address to, uint256 amount)'])

let failures = 0
function check(ok: boolean, what: string): void {
  console.log(`  ${ok ? 'ok' : 'FAIL'}: ${what}`)
  if (!ok) failures += 1
}

const usd = (usd8: bigint) => `$${formatUnits(usd8, 8)}`
const tokens = (raw: bigint, symbol: string) => `${raw} raw (${formatUnits(raw, 8)} ${symbol})`
const describeDecision = (d: ApprovalDecision) =>
  d.kind === 'approve' ? `approve at block ${d.block.number}, deadline ${d.deadline}` : `refuse ${d.code}`
const describeValue = (v: GiftValue) =>
  (v.kind === 'priced'
    ? `${usd(v.perSlotUsd8)} a slot, ${usd(v.totalUsd8)} in total, basis ${v.basis}`
    : `refuse ${v.reason} (${v.detail})`) + (v.feedBlock === undefined ? '' : `, multiplier checked against block ${v.feedBlock - 1n}`)
const feeOf = (r: TransactionReceipt) =>
  r.gasUsed * r.effectiveGasPrice + ((r as { l1Fee?: bigint | null }).l1Fee ?? 0n)

async function main(): Promise<void> {
  const source = readProjectEnv()
  const env = loadEnv(source)
  const mainnetEnv = loadMainnetReadEnv(source)
  const deployerKey = z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .safeParse(source.SEPOLIA_DEPLOYER_KEY)
  if (!deployerKey.success) throw new Error('Environment variable missing or malformed: SEPOLIA_DEPLOYER_KEY.')
  const record = z
    .object({ deployBlock: z.number().int().positive() })
    .parse(JSON.parse(readFileSync(sepoliaRecordPath, 'utf8')))
  const { vault, moistc } = loadSepoliaDeployment()
  const { moistbc } = SEPOLIA_TEST_TOKENS

  const mainnet = makePublicClient('base', mainnetEnv.BASE_MAINNET_RPC)
  const client = makePublicClient('base-sepolia', env.BASE_SEPOLIA_RPC)
  await Promise.all([assertChainId(mainnet, BASE_MAINNET_CHAIN_ID), assertChainId(client, BASE_SEPOLIA_CHAIN_ID)])

  console.log('Gate reads: country stamp, creation block, value and caps, holders-only drop')
  console.log(`Vault ${vault}, MOISTc ${moistc}, MOISTBc ${moistbc} (from the Base Sepolia deployment record)`)

  console.log('\n1. Coinbase country stamp, read on Base mainnet')
  const stamped = await readCountryStamp(mainnet, STAMPED)
  console.log(`  ${STAMPED}: ${JSON.stringify(stamped)}, decision ${JSON.stringify(stampDecision(stamped))}`)
  check(stamped.kind === 'country' && stamped.code === 'US', "the stamped address reads 'country' US")
  const freshAddress = privateKeyToAccount(generatePrivateKey()).address
  const fresh = await readCountryStamp(mainnet, freshAddress)
  console.log(`  fresh ${freshAddress}: ${JSON.stringify(fresh)}, decision ${JSON.stringify(stampDecision(fresh))}`)
  check(fresh.kind === 'none', "a fresh address reads 'none'")

  console.log(`\n2. Creation blocks of Sepolia gifts 45, 46 and 47, searched from block ${record.deployBlock}`)
  const creationBlocks = new Map<bigint, bigint>()
  for (const giftId of [45n, 46n, 47n]) {
    const block = await giftCreationBlock(client, vault, giftId, BigInt(record.deployBlock))
    creationBlocks.set(giftId, block)
    const [logs, before, after] = await Promise.all([
      client.getContractEvents({
        address: vault,
        abi: giftVaultAbi,
        eventName: 'GiftCreated',
        args: { giftId },
        fromBlock: block,
        toBlock: block,
        strict: true,
      }),
      client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'nextGiftId', blockNumber: block - 1n }),
      client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'nextGiftId', blockNumber: block }),
    ])
    const log = logs.find((l) => isAddressEqual(l.address, vault) && l.args.giftId === giftId)
    const receipt = log === undefined ? undefined : await client.getTransactionReceipt({ hash: log.transactionHash })
    console.log(`  gift ${giftId}: search says block ${block}; nextGiftId ${before} at ${block - 1n}, ${after} at ${block}`)
    if (receipt !== undefined) console.log(`    createGift ${EXPLORER}${receipt.transactionHash} in block ${receipt.blockNumber}`)
    check(logs.length === 1 && log !== undefined, `gift ${giftId}: exactly one GiftCreated for it in that block`)
    check(
      receipt !== undefined &&
        receipt.status === 'success' &&
        receipt.to !== null &&
        isAddressEqual(receipt.to, vault) &&
        receipt.blockNumber === block,
      `gift ${giftId}: its receipt succeeded, was sent to the vault and sits in that block`,
    )
    check(before <= giftId && giftId < after, `gift ${giftId}: nextGiftId at B-1 <= ${giftId} < nextGiftId at B`)
  }
  for (const [giftId, hash] of KNOWN_CREATES) {
    const receipt = await client.getTransactionReceipt({ hash })
    const created = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftCreated', logs: receipt.logs }).find(
      (l) => isAddressEqual(l.address, vault) && l.args.giftId === giftId,
    )
    console.log(`  known createGift for gift ${giftId}: ${EXPLORER}${hash} in block ${receipt.blockNumber}`)
    check(
      created !== undefined && receipt.blockNumber === creationBlocks.get(giftId),
      `gift ${giftId}: the known transaction creates it, in the block the search found`,
    )
  }

  console.log('\n3. Values and caps')
  const gift46 = await readGift(client, vault, 46n)
  const value46 = await giftValue({ chainId: BASE_SEPOLIA_CHAIN_ID, mainnetClient: mainnet }, gift46, creationBlocks.get(46n) ?? 0n)
  const caps46 = value46.kind === 'priced' ? capsDecision(gift46, value46) : undefined
  console.log(`  gift 46, ${tokens(gift46.amountPerSlot, 'MOISTc')} x ${gift46.slots}: ${describeValue(value46)}`)
  console.log(`    caps ${JSON.stringify(caps46)}`)
  check(value46.kind === 'priced' && value46.basis === 'testnet_stand_in', 'gift 46 is priced as a testnet stand-in')
  check(caps46?.allowed === true, 'gift 46 is within the caps')

  const nvda = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA') as Stock
  const nvdaPrice = await readGiftPrice(mainnet, nvda, PRICE_BLOCK)
  if (nvdaPrice.kind !== 'fresh') throw new Error(`NVDA has no fresh price at block ${PRICE_BLOCK}: ${nvdaPrice.reason}.`)
  console.log(`  NVDA at mainnet block ${PRICE_BLOCK}: ${usd(nvdaPrice.answer)} a token (${nvdaPrice.basis})`)
  // Sized from the price at PRICE_BLOCK so each lands on the same side of the caps whatever NVDA costs:
  // the 50% gift rounds down to at most $50, the 110% gift rounds up to at least $110.
  const halfCap = ((HUNDRED_USD8 / 2n) * ONE_TOKEN) / nvdaPrice.answer
  const overCap = (((HUNDRED_USD8 * 11n) / 10n) * ONE_TOKEN + nvdaPrice.answer - 1n) / nvdaPrice.answer
  const madeUp: ReadonlyArray<readonly [string, bigint, number, object]> = [
    ['personal gift worth 50% of $100', halfCap, 1, { allowed: true, sponsorGas: true }],
    ['personal gift worth 110% of $100', overCap, 1, { allowed: false, reason: 'over_personal_cap' }],
    ['500-slot drop of 1,000 raw a slot', 1_000n, 500, { allowed: true, sponsorGas: false }],
  ]
  for (const [label, amountPerSlot, slots, expected] of madeUp) {
    const gift = { token: nvda.token, amountPerSlot, slots }
    const value = await giftValue({ chainId: BASE_MAINNET_CHAIN_ID, mainnetClient: mainnet }, gift, PRICE_BLOCK)
    const caps = value.kind === 'priced' ? capsDecision(gift, value) : undefined
    console.log(`  ${label}: ${tokens(amountPerSlot, 'NVDAc')} x ${slots}: ${describeValue(value)}`)
    check(
      value.kind === 'priced' && value.feedBlock !== undefined && JSON.stringify(caps) === JSON.stringify(expected),
      `${label}: caps ${JSON.stringify(caps)}, its answer's multiplier checked`,
    )
  }

  console.log('\n4. Holders-only drops on Base Sepolia')
  const domain = moiDomain(BASE_SEPOLIA_CHAIN_ID, vault)
  const approverAccount = privateKeyToAccount(env.SEPOLIA_APPROVER_KEY)
  const deployer = privateKeyToAccount(deployerKey.data as Hex)
  const deployerWallet = createWalletClient({
    account: deployer,
    chain: chainFor['base-sepolia'],
    transport: http(env.BASE_SEPOLIA_RPC, { timeout: 10_000 }),
  })
  const relayerWallet = makeRelayerWalletClient('base-sepolia', env.BASE_SEPOLIA_RPC, env.SEPOLIA_RELAYER_KEY)
  const relayer = relayerWallet.account.address
  const approverDeps = { client, vault, approverAccount, store: makeStore(loadStoreEnv(source)) }
  const receipts: TransactionReceipt[] = []

  // Load-balanced public nodes can trail each other by a block, so a read that depends on a mined
  // transaction waits until the node it reaches has seen that block.
  async function waitForBlock(target: bigint): Promise<void> {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if ((await client.getBlockNumber()) >= target) return
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    throw new Error(`The RPC never reached block ${target}.`)
  }
  async function mined(hash: Hash, label: string): Promise<TransactionReceipt> {
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS })
    if (receipt.status !== 'success') throw new Error(`${label} reverted: ${EXPLORER}${hash}`)
    await waitForBlock(receipt.blockNumber)
    receipts.push(receipt)
    console.log(`  ${label}: ${EXPLORER}${hash}`)
    return receipt
  }
  const nonceOf = (address: Address) => client.getTransactionCount({ address, blockTag: 'pending' })
  // Another proof may send from the same deployer, so each send waits until none of its transactions is pending,
  // and two sends never take the same nonce.
  async function deployerSend(send: () => Promise<Hash>): Promise<Hash> {
    for (let attempt = 0; attempt < DEPLOYER_IDLE_TRIES; attempt += 1) {
      const [pending, latest] = await Promise.all([
        client.getTransactionCount({ address: deployer.address, blockTag: 'pending' }),
        client.getTransactionCount({ address: deployer.address, blockTag: 'latest' }),
      ])
      if (pending === latest) return send()
      console.log(`  the deployer has ${pending - latest} pending transaction(s); waiting before the next send`)
      await new Promise((resolve) => setTimeout(resolve, DEPLOYER_IDLE_WAIT_MS))
    }
    throw new Error('The deployer still had a pending transaction after 5 minutes. Nothing more was sent.')
  }
  const balanceOf = (token: Address, account: Address, blockNumber?: bigint) =>
    client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [account], blockNumber })
  const liabilities = (blockNumber?: bigint) =>
    client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'liabilities', args: [moistc], blockNumber })
  const signClaim = (key: ReturnType<typeof privateKeyToAccount>, giftId: bigint, recipient: Address) =>
    key.signTypedData({ domain, types: moiTypes, primaryType: 'Claim', message: { giftId, recipient } })

  const start = await client.getBlock()
  const needed = DROP_PER_SLOT * BigInt(DROP_SLOTS) * 2n
  const [liveApprover, deployerMoistc, deployerEthStart, relayerEthStart, owedStart] = await Promise.all([
    readApprover(client, vault),
    balanceOf(moistc, deployer.address, start.number),
    client.getBalance({ address: deployer.address, blockNumber: start.number }),
    client.getBalance({ address: relayer, blockNumber: start.number }),
    liabilities(start.number),
  ])
  console.log(`  block ${start.number}; deployer ${deployer.address}, relayer ${relayer}`)
  console.log(`  vault owes ${tokens(owedStart, 'MOISTc')} before this run`)
  const preflight: Array<[boolean, string]> = [
    [isAddressEqual(liveApprover, approverAccount.address), 'the vault approver is our approver key'],
    [deployerMoistc >= needed, 'the deployer holds both drops worth of MOISTc'],
    [deployerEthStart > 0n && relayerEthStart > 0n, 'the deployer and the relayer hold test ETH'],
  ]
  for (const [ok, what] of preflight) {
    if (!ok) throw new Error(`Preflight failed: ${what}. Nothing was sent.`)
  }

  const recipientA = privateKeyToAccount(generatePrivateKey()).address
  const recipientB = privateKeyToAccount(generatePrivateKey()).address
  console.log(`  fresh recipients A ${recipientA} and B ${recipientB}`)
  const mintCall = await client.simulateContract({
    address: moistbc,
    abi: mintAbi,
    functionName: 'mint',
    args: [recipientA, GATE_MINT],
    account: deployer,
  })
  const mintReceipt = await mined(await deployerSend(() => deployerWallet.writeContract(mintCall.request)), 'mint 1 MOISTBc to A')
  const gateHeld = await balanceOf(moistbc, recipientA, mintReceipt.blockNumber)
  check(gateHeld === GATE_MINT, `A holds ${tokens(gateHeld, 'MOISTBc')}`)

  const approveCall = await client.simulateContract({
    address: moistc,
    abi: erc20Abi,
    functionName: 'approve',
    args: [vault, needed],
    account: deployer,
  })
  await mined(await deployerSend(() => deployerWallet.writeContract(approveCall.request)), `approve the vault for ${tokens(needed, 'MOISTc')}`)

  async function createDrop(gateToken: Address, label: string) {
    const claimKey = privateKeyToAccount(generatePrivateKey())
    const opensAt = (await client.getBlock()).timestamp
    const keyProof = await claimKey.signTypedData({
      domain,
      types: moiTypes,
      primaryType: 'KeyProof',
      message: { sender: deployer.address },
    })
    const call = await client.simulateContract({
      address: vault,
      abi: giftVaultAbi,
      functionName: 'createGift',
      args: [
        {
          token: moistc,
          amountPerSlot: DROP_PER_SLOT,
          slots: DROP_SLOTS,
          claimKey: claimKey.address,
          opensAt,
          expiry: opensAt + DROP_LIFETIME_SECONDS,
          gateToken,
          gateMin: 1n,
          sealedNote: '0x',
        },
        keyProof,
      ],
      account: deployer,
    })
    const receipt = await mined(await deployerSend(() => deployerWallet.writeContract(call.request)), label)
    const created = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftCreated', logs: receipt.logs }).find(
      (l) => isAddressEqual(l.address, vault) && isAddressEqual(l.args.claimKey, claimKey.address),
    )
    if (created === undefined) throw new Error(`${label} emitted no GiftCreated from the vault.`)
    const gift = await readGift(client, vault, created.args.giftId)
    console.log(`    gift ${created.args.giftId}: gate ${gift.gateToken}, gateMin ${gift.gateMin}, slots ${gift.slots}`)
    check(isAddressEqual(gift.gateToken, gateToken) && gift.gateMin === 1n, `gift ${created.args.giftId} reads back its gate`)
    return { giftId: created.args.giftId, claimKey }
  }

  const holders = await createDrop(moistbc, 'createGift: 2 slots of 0.01 MOISTc for MOISTBc holders')
  const relayerNonceStart = await nonceOf(relayer)
  const keyA = await signClaim(holders.claimKey, holders.giftId, recipientA)
  const decisionA = await decideApproval(approverDeps, { giftId: holders.giftId, recipient: recipientA, keySignature: keyA })
  console.log(`  decideApproval for A, a holder: ${describeDecision(decisionA)}`)
  check(decisionA.kind === 'approve', 'A is approved')
  if (decisionA.kind !== 'approve') throw new Error('The approver refused a holder; nothing more is sent.')
  const moistcBefore = await balanceOf(moistc, recipientA)
  const relayerDeps: RelayerDeps = {
    chainId: BASE_SEPOLIA_CHAIN_ID,
    client,
    walletClient: relayerWallet,
    vault,
    store: makeStore(loadStoreEnv(source)),
    limits: relayerLimits(env),
    log: (line) => console.log(`  relayer log: ${JSON.stringify(line)}`),
  }
  const relayed = await withRelayerLock(relayerDeps, (lock) =>
    relayClaim(relayerDeps, lock, {
      giftId: holders.giftId,
      recipient: recipientA,
      keySignature: keyA,
      deadline: decisionA.deadline,
      approval: decisionA.approval,
    }),
  )
  if (!relayed.ran) throw new Error(`The relayer lock was ${relayed.reason}.`)
  const sent = relayed.value
  if (sent.kind !== 'sent') throw new Error(`relayClaim did not land: ${sent.code} ${sent.detail ?? ''}`)
  await waitForBlock(sent.blockNumber)
  const claimReceipt = await client.getTransactionReceipt({ hash: sent.hash })
  receipts.push(claimReceipt)
  console.log(`  relayClaim to A: ${EXPLORER}${sent.hash}`)
  const claimed = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftClaimed', logs: claimReceipt.logs }).find(
    (l) => isAddressEqual(l.address, vault),
  )
  console.log(`    GiftClaimed: gift ${claimed?.args.giftId}, recipient ${claimed?.args.recipient}, amount ${claimed?.args.amount}`)
  check(
    claimed !== undefined &&
      claimed.args.giftId === holders.giftId &&
      isAddressEqual(claimed.args.recipient, recipientA) &&
      claimed.args.amount === DROP_PER_SLOT,
    'GiftClaimed names this drop, A and one slot',
  )
  const moistcAfter = await balanceOf(moistc, recipientA, sent.blockNumber)
  check(moistcAfter - moistcBefore === DROP_PER_SLOT, `A received exactly ${tokens(DROP_PER_SLOT, 'MOISTc')}`)
  const relayerNonceAfterClaim = await nonceOf(relayer)

  const keyB = await signClaim(holders.claimKey, holders.giftId, recipientB)
  const decisionB = await decideApproval(approverDeps, { giftId: holders.giftId, recipient: recipientB, keySignature: keyB })
  console.log(`  decideApproval for B, holding no MOISTBc: ${describeDecision(decisionB)}`)
  check(decisionB.kind === 'refuse' && decisionB.code === 'not_a_holder', "B is refused 'not_a_holder'")

  const untrusted = await createDrop(vault, "createGift: 2 slots of 0.01 MOISTc gated on the vault's own address")
  const keyU = await signClaim(untrusted.claimKey, untrusted.giftId, recipientB)
  const decisionU = await decideApproval(approverDeps, { giftId: untrusted.giftId, recipient: recipientB, keySignature: keyU })
  console.log(`  decideApproval on the vault-gated drop: ${describeDecision(decisionU)}`)
  check(decisionU.kind === 'refuse' && decisionU.code === 'gate_token_not_listed', "refused 'gate_token_not_listed'")
  const relayerNonceEnd = await nonceOf(relayer)
  check(
    relayerNonceAfterClaim === relayerNonceStart + 1 && relayerNonceEnd === relayerNonceAfterClaim,
    `the relayer sent only A's claim (nonce ${relayerNonceStart} to ${relayerNonceEnd})`,
  )

  for (const [giftId, unclaimed] of [
    [holders.giftId, 1n],
    [untrusted.giftId, 2n],
  ] as const) {
    const call = await client.simulateContract({
      address: vault,
      abi: giftVaultAbi,
      functionName: 'close',
      args: [giftId],
      account: deployer,
    })
    const receipt = await mined(await deployerSend(() => deployerWallet.writeContract(call.request)), `close gift ${giftId}`)
    const closed = parseEventLogs({ abi: giftVaultAbi, eventName: 'DropClosed', logs: receipt.logs }).find(
      (l) => isAddressEqual(l.address, vault) && l.args.giftId === giftId,
    )
    const state = (await readGift(client, vault, giftId)).state
    check(
      closed?.args.amount === unclaimed * DROP_PER_SLOT && state === GiftState.Closed,
      `gift ${giftId} closed, ${tokens(unclaimed * DROP_PER_SLOT, 'MOISTc')} back to the deployer`,
    )
  }
  const lastBlock = receipts.reduce((max, r) => (r.blockNumber > max ? r.blockNumber : max), start.number)
  const owedEnd = await liabilities(lastBlock)
  console.log(`  vault owes ${tokens(owedEnd, 'MOISTc')} after this run`)
  check(owedEnd === owedStart, 'nothing this run created is left owed')

  console.log('\nTest ETH spent (gas used times price plus the L1 fee, from the receipts)')
  const spent = receipts.reduce((sum, r) => sum + feeOf(r), 0n)
  const [deployerEthEnd, relayerEthEnd] = await Promise.all([
    client.getBalance({ address: deployer.address, blockNumber: lastBlock }),
    client.getBalance({ address: relayer, blockNumber: lastBlock }),
  ])
  const byBalances = deployerEthStart - deployerEthEnd + (relayerEthStart - relayerEthEnd)
  console.log(`  ${receipts.length} transactions, ${formatEther(spent)} ETH by receipts, ${formatEther(byBalances)} ETH by balances`)
  console.log(`  holders-only claim by the relayer used ${claimReceipt.gasUsed} gas`)
  check(byBalances === spent, 'the wallets moved by exactly the fees in the receipts')
  check(spent < SPEND_CAP_WEI, 'spend stays under the 0.003 test ETH cap')

  if (failures > 0) {
    console.log(`\nprove-gate-reads: ${failures} check(s) failed.`)
    process.exitCode = 1
    return
  }
  console.log('\nprove-gate-reads: every check passed.')
}

main().catch((error: unknown) => {
  const short = error instanceof Error ? (error as { shortMessage?: string }).shortMessage : undefined
  console.error(`prove-gate-reads: ${short ?? (error instanceof Error ? error.message : String(error))}`)
  process.exitCode = 1
})
