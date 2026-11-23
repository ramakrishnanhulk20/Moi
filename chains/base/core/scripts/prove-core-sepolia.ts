// Proves the server core end to end on Base Sepolia: the deployer funds a fresh personal gift, our approver
// signs an approval for it, our relayer sends the claim, and four bad requests are refused with nothing sent.
// The claim's transaction input must end with Moi's Builder Code, read back as bc_p21amm1z with ox. The token
// watch reads a reviewed MOISTc snapshot recorded under a test prefix, deleted at the end.
// It reads SEPOLIA_DEPLOYER_KEY, SEPOLIA_APPROVER_KEY, SEPOLIA_RELAYER_KEY and the store settings from the
// project .env, in memory only. Every relay runs under the relayer lock with the production store keys, so the
// shared nonce stays the truth. It prints addresses, hashes and signatures, never a key. Run: npm run prove:sepolia
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Attribution } from 'ox/erc8021'
import {
  bytesToHex,
  createWalletClient,
  erc20Abi,
  formatEther,
  formatUnits,
  hexToBytes,
  http,
  isAddress,
  isAddressEqual,
  parseEventLogs,
  zeroAddress,
  type Address,
  type Hash,
  type Hex,
  type TransactionReceipt,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { z } from 'zod'
import { b20TokenAbi } from '../src/abi/b20.ts'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import { decideApproval, type ApprovalDecision } from '../src/approver.ts'
import { POLICY_SCOPES, type TokenScope } from '../src/b20.ts'
import { assertChainId, chainFor, makePublicClient } from '../src/chain.ts'
import { loadSepoliaDeployment } from '../src/deployment.ts'
import { BUILDER_CODE, DATA_SUFFIX } from '../src/builderCode.ts'
import { approvalDigest, claimDigest, declineDigest, keyProofDigest, moiDomain, moiTypes } from '../src/eip712.ts'
import { loadEnv, loadStoreEnv } from '../src/env.ts'
import {
  makeRelayerWalletClient,
  relayClaim,
  relayerLimits,
  withRelayerLock,
  type ClaimToRelay,
  type RelayerDeps,
  type RelayResult,
} from '../src/relayer.ts'
import { makeStore } from '../src/store.ts'
import { holdKey, pricingKey, recordReview, reviewedKey } from '../src/tokenWatch.ts'
import { GiftState, readApprover, readGift } from '../src/vault.ts'
import { readLiveVectors, vectorsPath, type Vectors } from './gen-vectors.ts'
import { readProjectEnv } from './project-env.ts'

const SEPOLIA = 84532
const EXPLORER = 'https://base-sepolia.blockscout.com/tx/'
const GIFT_AMOUNT = 1_000_000n
const GIFT_LIFETIME_SECONDS = 7_200n
const MOISTC_DECIMALS = 8
const SPEND_CAP_WEI = 3_000_000_000_000_000n
const RECEIPT_TIMEOUT_MS = 120_000
// The token watch's keys for one token share its hash tag, so one script may delete them together.
const DELETE_KEYS = `#!lua flags=allow-key-locking
return redis.call('DEL', KEYS[1], KEYS[2], KEYS[3])`

// Set once the test-prefix token watch exists, and run once, whether the proof passes, fails or stops.
let clearWatch: () => Promise<void> = async () => undefined

let failures = 0
function check(ok: boolean, what: string): void {
  if (!ok) {
    failures += 1
    console.log(`  FAIL: ${what}`)
  }
}

function describeDecision(decision: ApprovalDecision): string {
  return decision.kind === 'approve'
    ? `approve, deadline ${decision.deadline}, approval ${decision.approval}`
    : `refuse ${decision.code}`
}

function describeRelay(result: RelayResult): string {
  if (result.kind === 'sent') return `sent ${EXPLORER}${result.hash} in block ${result.blockNumber}`
  return `refused ${result.code}${result.detail === undefined ? '' : ` (${result.detail})`}`
}

const moistcAmount = (raw: bigint) => `${raw} raw (${formatUnits(raw, MOISTC_DECIMALS)} MOISTc)`
const l1FeeOf = (receipt: TransactionReceipt) => (receipt as { l1Fee?: bigint | null }).l1Fee ?? 0n
const l2FeeOf = (receipt: TransactionReceipt) => receipt.gasUsed * receipt.effectiveGasPrice

async function main(): Promise<void> {
  const source = readProjectEnv()
  const env = loadEnv(source)
  const deployerKey = z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .safeParse(source.SEPOLIA_DEPLOYER_KEY)
  if (!deployerKey.success) throw new Error('Environment variable missing or malformed: SEPOLIA_DEPLOYER_KEY.')

  const deployment = loadSepoliaDeployment()
  const client = makePublicClient('base-sepolia', env.BASE_SEPOLIA_RPC)
  await assertChainId(client, SEPOLIA)
  if (deployment.chainId !== SEPOLIA) throw new Error('The deployment record is not for Base Sepolia.')

  const { vault, moistc } = deployment
  const domain = moiDomain(SEPOLIA, vault)
  const approverAccount = privateKeyToAccount(env.SEPOLIA_APPROVER_KEY)
  const deployer = privateKeyToAccount(deployerKey.data as Hex)
  const deployerWallet = createWalletClient({
    account: deployer,
    chain: chainFor['base-sepolia'],
    transport: http(env.BASE_SEPOLIA_RPC, { timeout: 10_000 }),
  })
  const relayerWallet = makeRelayerWalletClient('base-sepolia', env.BASE_SEPOLIA_RPC, env.SEPOLIA_RELAYER_KEY)
  const relayer = relayerWallet.account.address
  const relayerDeps: RelayerDeps = {
    chainId: SEPOLIA,
    client,
    walletClient: relayerWallet,
    vault,
    store: makeStore(loadStoreEnv(source)),
    limits: relayerLimits(env),
    log: (line) => console.log(`  relayer log: ${JSON.stringify(line)}`),
  }
  const relayUnderLock = async (claim: ClaimToRelay): Promise<RelayResult> => {
    const ran = await withRelayerLock(relayerDeps, (lock) => relayClaim(relayerDeps, lock, claim))
    if (!ran.ran) throw new Error(`The relayer lock was ${ran.reason}.`)
    return ran.value
  }
  // The relayer keeps the production store, whose nonce every sender shares; the token watch reads a test prefix.
  const watchStore = makeStore(loadStoreEnv(source), { prefix: `moi:test:core-${randomBytes(6).toString('hex')}:` })
  const approverDeps = { client, vault, approverAccount, store: watchStore }
  clearWatch = async () => {
    clearWatch = async () => undefined
    const keys = [reviewedKey, holdKey, pricingKey].map((key) => key(watchStore, SEPOLIA, moistc))
    const deleted = await watchStore.redis.eval(DELETE_KEYS, keys, [])
    console.log(`  deleted ${String(deleted)} token watch key(s) under ${watchStore.prefix}`)
  }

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
    return receipt
  }

  // The deployer wallet has no lock of its own, and another proof may be sending from it, so every deployer
  // send waits until no earlier one of its transactions is still pending.
  async function deployerIdle(): Promise<void> {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const [pending, latest] = await Promise.all([
        client.getTransactionCount({ address: deployer.address, blockTag: 'pending' }),
        client.getTransactionCount({ address: deployer.address, blockTag: 'latest' }),
      ])
      if (pending === latest) return
      console.log(`  the deployer has ${pending - latest} transaction(s) in flight; waiting`)
      await new Promise((resolve) => setTimeout(resolve, 5_000))
    }
    throw new Error('The deployer stayed busy for five minutes; nothing more was sent.')
  }

  const blockTime = async () => (await client.getBlock()).timestamp
  const nonceOf = (address: Address) => client.getTransactionCount({ address, blockTag: 'pending' })
  const ethAt = (address: Address, blockNumber: bigint) => client.getBalance({ address, blockNumber })
  const moistcOf = (address: Address, blockNumber?: bigint) =>
    client.readContract({ address: moistc, abi: erc20Abi, functionName: 'balanceOf', args: [address], blockNumber })
  const signClaim = (signer: typeof deployer, giftId: bigint, recipient: Address) =>
    signer.signTypedData({ domain, types: moiTypes, primaryType: 'Claim', message: { giftId, recipient } })

  const start = await client.getBlock()
  console.log('Moi server core on Base Sepolia: approve and relay one real claim')
  console.log(`RPC chain id ${await client.getChainId()}, block ${start.number}, block time ${start.timestamp}`)
  console.log(`Vault ${vault}, MOISTc ${moistc} (from chains/base/contracts/deployments/base-sepolia-vault.json)`)

  console.log('\nPreflight (nothing is sent unless every line holds)')
  const scopes = Object.keys(POLICY_SCOPES) as TokenScope[]
  const [liveApprover, listed, deployerMoistc, deployerEthStart, relayerEthStart, ...policyIds] = await Promise.all([
    readApprover(client, vault),
    client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'isListed', args: [moistc] }),
    moistcOf(deployer.address, start.number),
    ethAt(deployer.address, start.number),
    ethAt(relayer, start.number),
    ...scopes.map((scope) =>
      client.readContract({
        address: moistc,
        abi: b20TokenAbi,
        functionName: 'policyId',
        args: [POLICY_SCOPES[scope]],
      }),
    ),
  ])
  const relayerOnRecord = source.SEPOLIA_RELAYER_ADDRESS
  console.log(`  vault approver() ${liveApprover}, our approver key ${approverAccount.address}`)
  console.log(`  relayer ${relayer}, holds ${formatEther(relayerEthStart)} ETH`)
  console.log(`  deployer ${deployer.address}, holds ${formatEther(deployerEthStart)} ETH`)
  console.log(`  deployer holds ${moistcAmount(deployerMoistc)}; MOISTc listed on the vault: ${listed}`)
  console.log(`  MOISTc policy ids read live: ${scopes.map((s, i) => `${s} ${policyIds[i]}`).join(', ')}`)
  const preflight: Array<[boolean, string]> = [
    [isAddressEqual(liveApprover, approverAccount.address), 'the vault approver is our approver key'],
    [
      relayerOnRecord === undefined || (isAddress(relayerOnRecord) && isAddressEqual(relayerOnRecord, relayer)),
      'the relayer key matches SEPOLIA_RELAYER_ADDRESS',
    ],
    [listed, 'MOISTc is listed'],
    [deployerMoistc >= GIFT_AMOUNT, 'the deployer holds the gift amount'],
    [deployerEthStart > 0n && relayerEthStart > 0n, 'the deployer and the relayer hold test ETH'],
  ]
  for (const [ok, what] of preflight) {
    if (!ok) throw new Error(`Preflight failed: ${what}. Nothing was sent.`)
  }
  const review = await recordReview({ client, chainId: SEPOLIA, vault, store: watchStore }, moistc, start.number)
  if (review.kind !== 'recorded') throw new Error(`Preflight failed: MOISTc was not reviewed (${review.kind}). Nothing was sent.`)
  console.log(`  MOISTc reviewed for the token watch under ${watchStore.prefix} at block ${start.number}`)

  const claimKey = privateKeyToAccount(generatePrivateKey())
  const recipient = privateKeyToAccount(generatePrivateKey()).address
  console.log('\n1. A fresh personal gift, funded by the deployer')
  console.log(`  claim key ${claimKey.address} and recipient ${recipient}, both made in memory for this run`)

  const approveCall = await client.simulateContract({
    address: moistc,
    abi: erc20Abi,
    functionName: 'approve',
    args: [vault, GIFT_AMOUNT],
    account: deployer,
  })
  await deployerIdle()
  const approveHash = await deployerWallet.writeContract(approveCall.request)
  const approveReceipt = await mined(approveHash, 'approve')
  const allowance = await client.readContract({
    address: moistc,
    abi: erc20Abi,
    functionName: 'allowance',
    args: [deployer.address, vault],
    blockNumber: approveReceipt.blockNumber,
  })
  console.log(`  approve: the vault may pull ${moistcAmount(allowance)}`)
  console.log(`    ${EXPLORER}${approveHash}`)
  check(allowance === GIFT_AMOUNT, `allowance is ${allowance}, expected exactly ${GIFT_AMOUNT}`)

  const opensAt = await blockTime()
  const expiry = opensAt + GIFT_LIFETIME_SECONDS
  const keyProof = await claimKey.signTypedData({
    domain,
    types: moiTypes,
    primaryType: 'KeyProof',
    message: { sender: deployer.address },
  })
  const createCall = await client.simulateContract({
    address: vault,
    abi: giftVaultAbi,
    functionName: 'createGift',
    args: [
      {
        token: moistc,
        amountPerSlot: GIFT_AMOUNT,
        slots: 1,
        claimKey: claimKey.address,
        opensAt,
        expiry,
        gateToken: zeroAddress,
        gateMin: 0n,
        sealedNote: '0x',
      },
      keyProof,
    ],
    account: deployer,
  })
  await deployerIdle()
  const createHash = await deployerWallet.writeContract(createCall.request)
  const createReceipt = await mined(createHash, 'createGift')
  const created = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftCreated', logs: createReceipt.logs }).find(
    (log) =>
      isAddressEqual(log.address, vault) &&
      isAddressEqual(log.args.sender, deployer.address) &&
      isAddressEqual(log.args.claimKey, claimKey.address),
  )
  if (created === undefined) throw new Error(`createGift emitted no GiftCreated from the vault: ${createHash}`)
  const giftId = created.args.giftId
  const gift = await readGift(client, vault, giftId)
  console.log(`  createGift: new gift id ${giftId}`)
  console.log(`    ${EXPLORER}${createHash}`)
  console.log(
    `  read back: state ${gift.state} (Open), ${moistcAmount(gift.amountPerSlot)}, slots ${gift.slots}, ` +
      `opens ${gift.opensAt}, expires ${gift.expiry}, gate ${gift.gateToken}`,
  )
  check(
    gift.state === GiftState.Open && gift.slots === 1 && gift.amountPerSlot === GIFT_AMOUNT,
    'the gift reads back open, with one slot of the gift amount',
  )
  check(
    isAddressEqual(gift.claimKey, claimKey.address) && gift.opensAt === opensAt && gift.expiry === expiry,
    'the gift reads back with our claim key and times',
  )

  const keySignature = await signClaim(claimKey, giftId, recipient)
  const decision = await decideApproval(approverDeps, { giftId, recipient, keySignature })
  console.log('\n2. The approval decision')
  const decidedAt =
    decision.kind === 'approve' ? ` at block ${decision.block.number}, block time ${decision.block.timestamp}` : ''
  console.log(`  decideApproval${decidedAt}: ${describeDecision(decision)}`)
  if (decision.kind !== 'approve') throw new Error('The approver refused a clean claim.')
  check(decision.deadline === decision.block.timestamp + 300n, 'the deadline is block time plus 300 s')
  check(decision.block.number >= createReceipt.blockNumber, 'the decision read a block at or after the gift')

  // Refusals (b) to (d) need the gift still open: the vault and decideApproval check the gift's state before
  // the recipient, the key signature and the approval, so on a spent gift all three would read gift_not_open.
  const relayerNonceBefore = await nonceOf(relayer)
  console.log('\n3. Refusals while the gift is still open, each run before the claim is sent')
  const wrongKey = privateKeyToAccount(generatePrivateKey())
  const refusalB = await decideApproval(approverDeps, {
    giftId,
    recipient,
    keySignature: await signClaim(wrongKey, giftId, recipient),
  })
  console.log(`  (b) claim signature by a wrong key, ${wrongKey.address}: ${describeDecision(refusalB)}`)
  check(refusalB.kind === 'refuse' && refusalB.code === 'bad_key_signature', 'refusal (b) is bad_key_signature')

  const refusalC = await decideApproval(approverDeps, {
    giftId,
    recipient: moistc,
    keySignature: await signClaim(claimKey, giftId, moistc),
  })
  console.log(`  (c) MOISTc's own address as recipient, signed by the real claim key: ${describeDecision(refusalC)}`)
  check(refusalC.kind === 'refuse' && refusalC.code === 'bad_recipient', 'refusal (c) is bad_recipient')

  const tampered = hexToBytes(decision.approval)
  tampered[10] = (tampered[10] ?? 0) ^ 0x01
  const refusalD = await relayUnderLock({
    giftId,
    recipient,
    keySignature,
    deadline: decision.deadline,
    approval: bytesToHex(tampered),
  })
  console.log(`  (d) relayClaim with byte 10 of the approval changed: ${describeRelay(refusalD)}`)
  check(
    refusalD.kind === 'refused' && refusalD.code === 'simulation_failed' && refusalD.detail === 'BadApproval',
    'refusal (d) is simulation_failed with BadApproval',
  )
  const relayerNonceAfterOpenRefusals = await nonceOf(relayer)
  check(relayerNonceAfterOpenRefusals === relayerNonceBefore, 'the relayer sent nothing for refusals (b) to (d)')

  console.log('\n4. The claim, sent by the relayer')
  const balanceBefore = await moistcOf(recipient)
  console.log(`  recipient MOISTc before: ${moistcAmount(balanceBefore)}`)
  const sent = await relayUnderLock({
    giftId,
    recipient,
    keySignature,
    deadline: decision.deadline,
    approval: decision.approval,
  })
  console.log(`  relayClaim: ${describeRelay(sent)}`)
  if (sent.kind !== 'sent') throw new Error('The relayer did not land the claim.')
  await waitForBlock(sent.blockNumber)
  const [claimTx, claimReceipt] = await Promise.all([
    client.getTransaction({ hash: sent.hash }),
    client.getTransactionReceipt({ hash: sent.hash }),
  ])
  console.log(`  sent from ${claimTx.from} (the relayer) to ${claimTx.to} (the vault)`)
  check(isAddressEqual(claimTx.from, relayer), 'the claim transaction came from the relayer')
  const attribution = Attribution.fromData(claimTx.input)
  console.log(`  input ends with ${claimTx.input.slice(-(DATA_SUFFIX.length - 2))}; ox reads ${JSON.stringify(attribution)}`)
  check(claimTx.input.toLowerCase().endsWith(DATA_SUFFIX.slice(2).toLowerCase()), 'the claim input ends with DATA_SUFFIX')
  check(attribution?.codes?.length === 1 && attribution.codes[0] === BUILDER_CODE, `the Builder Code decodes to ${BUILDER_CODE}`)
  const claimEvent = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftClaimed', logs: claimReceipt.logs }).find(
    (log) => isAddressEqual(log.address, vault),
  )
  if (claimEvent === undefined) {
    check(false, 'the claim receipt holds a GiftClaimed event from the vault')
  } else {
    const e = claimEvent.args
    console.log(
      `  GiftClaimed: giftId ${e.giftId}, recipient ${e.recipient}, submitter ${e.submitter}, ` +
        `amount ${e.amount}, claimedSoFar ${e.claimedSoFar}`,
    )
    check(isAddressEqual(e.submitter, relayer), 'the GiftClaimed submitter is the relayer')
  }
  check(
    sent.claimed.giftId === giftId &&
      isAddressEqual(sent.claimed.recipient, recipient) &&
      sent.claimed.amount === GIFT_AMOUNT,
    'relayClaim reports this gift, this recipient and the gift amount',
  )
  const balanceAfter = await moistcOf(recipient, sent.blockNumber)
  console.log(`  recipient MOISTc after: ${moistcAmount(balanceAfter)}, moved by ${balanceAfter - balanceBefore}`)
  check(balanceAfter - balanceBefore === GIFT_AMOUNT, `the recipient balance moved by exactly ${GIFT_AMOUNT}`)
  const relayerNonceAfterClaim = await nonceOf(relayer)
  check(relayerNonceAfterClaim === relayerNonceBefore + 1, 'the relayer sent exactly one transaction, the claim')

  console.log('\n5. Refusal after the claim')
  const refusalA = await decideApproval(approverDeps, { giftId, recipient, keySignature })
  console.log(`  (a) the same recipient again: ${describeDecision(refusalA)}`)
  check(refusalA.kind === 'refuse' && refusalA.code === 'gift_not_open', 'refusal (a) is gift_not_open')
  const spent = await readGift(client, vault, giftId)
  check(spent.state === GiftState.Claimed, 'the personal gift now reads Claimed')
  const relayerNonceEnd = await nonceOf(relayer)
  check(relayerNonceEnd === relayerNonceAfterClaim, 'the relayer sent nothing for refusal (a)')

  console.log('\n6. Live digests against test/vectors/eip712-sepolia.json')
  const recorded = JSON.parse(readFileSync(vectorsPath, 'utf8')) as Vectors
  const liveBlock = await client.getBlockNumber()
  const live = await readLiveVectors(client, vault, liveBlock)
  // Each row: the digest in the file, the vault's answer now, and ours.
  const rows: ReadonlyArray<readonly [Hex, Hex | undefined, Hex]> = [
    ...recorded.keyProof.map((v, i) => [v.digest, live.keyProof[i]?.digest, keyProofDigest(domain, v.sender)] as const),
    ...recorded.claim.map(
      (v, i) => [v.digest, live.claim[i]?.digest, claimDigest(domain, BigInt(v.giftId), v.recipient)] as const,
    ),
    ...recorded.decline.map((v, i) => [v.digest, live.decline[i]?.digest, declineDigest(domain, BigInt(v.giftId))] as const),
    ...recorded.approval.map(
      (v, i) =>
        [
          v.digest,
          live.approval[i]?.digest,
          approvalDigest(domain, BigInt(v.giftId), v.recipient, BigInt(v.deadline)),
        ] as const,
    ),
  ]
  const matching = rows.filter(([file, chain, ours]) => file === chain && chain === ours).length
  console.log(
    `  ${matching} of ${rows.length} digests read live from the vault at block ${liveBlock} match the file ` +
      `(recorded at block ${recorded.blockNumber}) and our own functions`,
  )
  check(isAddressEqual(recorded.vault, vault) && recorded.chainId === SEPOLIA, 'the vectors file is for this vault')
  check(rows.length === 16 && matching === 16, 'all 16 live digests match')

  console.log('\nFour refusals and what was sent')
  console.log(`  (a) the same recipient again, personal gift spent: ${describeDecision(refusalA)}`)
  console.log(`  (b) a claim signature by a wrong key: ${describeDecision(refusalB)}`)
  console.log(`  (c) MOISTc's own address as recipient: ${describeDecision(refusalC)}`)
  console.log(`  (d) relayClaim with one byte of the approval changed: ${describeRelay(refusalD)}`)
  console.log(`  relayer nonce ${relayerNonceBefore} before the refusals and ${relayerNonceEnd} after: the claim only`)

  console.log('\nTest ETH spent (receipts: gas used times price, plus the L1 data fee; and the wallets\' balances)')
  const spends: Array<[string, TransactionReceipt]> = [
    ['approve (deployer)', approveReceipt],
    ['createGift (deployer)', createReceipt],
    ['claim (relayer)', claimReceipt],
  ]
  for (const [label, r] of spends) {
    const total = l2FeeOf(r) + l1FeeOf(r)
    console.log(
      `  ${label}: gas ${r.gasUsed}, L2 ${formatEther(l2FeeOf(r))} + L1 ${formatEther(l1FeeOf(r))} ` +
        `= ${formatEther(total)} ETH`,
    )
  }
  const fromReceipts = spends.reduce((sum, [, r]) => sum + l2FeeOf(r) + l1FeeOf(r), 0n)
  const [deployerEthEnd, relayerEthEnd] = await Promise.all([
    ethAt(deployer.address, createReceipt.blockNumber),
    ethAt(relayer, claimReceipt.blockNumber),
  ])
  const deployerSpent = deployerEthStart - deployerEthEnd
  const relayerSpent = relayerEthStart - relayerEthEnd
  console.log(`  total from receipts ${formatEther(fromReceipts)} ETH`)
  console.log(
    `  total from balances ${formatEther(deployerSpent + relayerSpent)} ETH ` +
      `(deployer ${formatEther(deployerSpent)}, relayer ${formatEther(relayerSpent)})`,
  )
  const unexplained = deployerSpent + relayerSpent - fromReceipts
  console.log(
    unexplained === 0n
      ? '  the wallets moved by exactly the fees in the receipts'
      : `  the wallets moved by ${unexplained} wei more than the receipts' gas and L1 fields show`,
  )
  check(deployerSpent + relayerSpent < SPEND_CAP_WEI, 'spend stays under the 0.003 test ETH cap')

  await clearWatch()
  if (failures > 0) {
    console.log(`\nprove-core-sepolia: ${failures} check(s) failed.`)
    process.exitCode = 1
    return
  }
  console.log('\nprove-core-sepolia: every check passed.')
}

main().catch((error: unknown) => {
  const short = error instanceof Error ? (error as { shortMessage?: string }).shortMessage : undefined
  console.error(`prove-core-sepolia: ${short ?? (error instanceof Error ? error.message : String(error))}`)
  process.exitCode = 1
  return clearWatch()
})
