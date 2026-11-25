// Rebuilds the BNB Chain vault's claim history once, without reading event logs: no free endpoint serves this
// vault's logs from October 2026 (measured on 25 November 2026), but keyless endpoints still serve its old state.
//   npx tsx scripts/backfill-bnb-claims.ts      (from apps/web)
// What it reads: nextGiftId and every gift's state at one recent block, then for each gift the first block
// where its state reads Claimed, found by binary search of getGift at past blocks on Alchemy's public BNB node
// (zan.top serves old code but refuses eth_call without an account, measured 25 November 2026). That block
// and its receipts come from the official node, bsc-dataseed, and the
// GiftClaimed log is parsed strictly with the BNB vault's ABI: emitted by the vault, for that gift, in a
// successful transaction sent to the vault. A BNB gift has one slot, so each claimed gift has exactly one claim.
// What it writes: chains/bnb/deployments/claims-history.json, and only when every gift up to nextGiftId - 1
// is claimed and exactly one claim was found for each. Nothing else; it signs and sends nothing.
// Not covered: a gift refunded or still open at the read block (it refuses to write), a claim inside a
// transaction sent to another contract first (it refuses), and a reorganisation deeper than 15 blocks.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPublicClient, decodeEventLog, getAbiItem, getAddress, http, toEventSelector, type Address, type Hash } from 'viem'
import { bsc } from 'viem/chains'
import { DEFAULT_BSC_RPC_URL } from '@moi/bnb/chain'
import { giftVaultAbi } from '@moi/bnb/generated/giftVaultAbi'
import { vaultOn } from '../src/lib/vaults.ts'

const CONFIRMATIONS = 15n
// The BNB vault's GiftVault.State: 0 none, 1 open, 2 claimed, 3 refunded.
const CLAIMED = 2
// Claims the BNB README already links, so a disagreement with the published record stops the run.
const KNOWN_CLAIMS: ReadonlyMap<number, Hash> = new Map([
  [1, '0x6a13e2e8f14630a8a4777bf7bae7befa21154fe64ba0e64d58a7ccdca71978e8'],
  [2, '0x660e8ebcc983db623db05e87fa7e0c7f4583ff208f7fdb884864d86c0825e28e'],
  [3, '0x2964c2a78897a96976e4237bd103c6e7c163eabbf2a8a956e5e0873fba000eb6'],
  [11, '0x9342094463ac3c5b725b061e6f6a8e9a40da25041e2f43931c28c37ef4b7c73d'],
])
const OUT = fileURLToPath(new URL('../../../chains/bnb/deployments/claims-history.json', import.meta.url))

const record = vaultOn('BNB Chain')
if (record === undefined || record.chainId !== 56) throw new Error('No BNB Chain vault in src/lib/vaults.ts.')
const vault: Address = getAddress(record.address)
const deployBlock = BigInt(record.deployBlock)
const claimTopic = toEventSelector(getAbiItem({ abi: giftVaultAbi, name: 'GiftClaimed' }))

// A public endpoint throttles bursts, so a refused call is retried after a pause.
const archive = createPublicClient({ chain: bsc, transport: http('https://bsc-mainnet.public.blastapi.io', { timeout: 20_000, retryCount: 3, retryDelay: 2_000 }) })
const official = createPublicClient({ chain: bsc, transport: http(DEFAULT_BSC_RPC_URL, { timeout: 20_000, retryCount: 3, retryDelay: 1_000 }) })

function stop(message: string): never {
  console.error(`Not written: ${message}`)
  process.exit(1)
}

const short = (address: string) => `${address.slice(0, 6)}...${address.slice(-4)}`

async function stateAt(giftId: bigint, blockNumber: bigint): Promise<number> {
  const gift = await archive.readContract({ address: vault, abi: giftVaultAbi, functionName: 'getGift', args: [giftId], blockNumber })
  return gift.state
}

type Claim = { giftId: number; recipient: Address; txHash: Hash; block: number }

async function claimIn(giftId: bigint, blockNumber: bigint): Promise<Claim> {
  const block = await official.getBlock({ blockNumber, includeTransactions: true })
  const toVault = block.transactions.filter((tx) => tx.to !== null && getAddress(tx.to) === vault)
  const found: Claim[] = []
  for (const tx of toVault) {
    const receipt = await official.getTransactionReceipt({ hash: tx.hash })
    if (receipt.blockNumber !== blockNumber) stop(`the receipt of ${tx.hash} names block ${receipt.blockNumber}, not ${blockNumber}.`)
    for (const log of receipt.logs) {
      if (getAddress(log.address) !== vault || log.topics[0] !== claimTopic) continue
      const event = decodeEventLog({ abi: giftVaultAbi, eventName: 'GiftClaimed', data: log.data, topics: log.topics, strict: true })
      if (event.args.giftId !== giftId) continue
      if (receipt.status !== 'success') stop(`gift ${giftId}'s claim log sits in a failed transaction ${tx.hash}.`)
      found.push({ giftId: Number(giftId), recipient: getAddress(event.args.recipient), txHash: tx.hash, block: Number(blockNumber) })
    }
  }
  if (found.length !== 1) stop(`block ${blockNumber} holds ${found.length} claims of gift ${giftId}, expected exactly one.`)
  return found[0] as Claim
}

if ((await archive.getChainId()) !== 56 || (await official.getChainId()) !== 56) stop('an endpoint is not on BNB Chain (56).')
const readBlock = (await official.getBlockNumber()) - CONFIRMATIONS
const nextGiftId = await archive.readContract({ address: vault, abi: giftVaultAbi, functionName: 'nextGiftId', blockNumber: readBlock })
const throughGiftId = nextGiftId - 1n
if (throughGiftId < 1n) stop(`the vault has no gifts at block ${readBlock}.`)
console.log(`Vault ${vault}, read at block ${readBlock}: gifts 1 to ${throughGiftId}. Deploy block ${deployBlock}.`)

const claims: Claim[] = []
for (let giftId = 1n; giftId <= throughGiftId; giftId += 1n) {
  if ((await stateAt(giftId, readBlock)) !== CLAIMED) stop(`gift ${giftId} is not claimed at block ${readBlock}, so its history is not fixed yet.`)
  if ((await stateAt(giftId, deployBlock)) === CLAIMED) stop(`gift ${giftId} reads claimed at the deploy block.`)
  let low = deployBlock
  let high = readBlock
  while (high - low > 1n) {
    const middle = (low + high) / 2n
    if ((await stateAt(giftId, middle)) === CLAIMED) high = middle
    else low = middle
  }
  const claim = await claimIn(giftId, high)
  const known = KNOWN_CLAIMS.get(claim.giftId)
  if (known !== undefined && known !== claim.txHash.toLowerCase()) stop(`gift ${giftId} was claimed in ${claim.txHash}, but the README links ${known}.`)
  claims.push(claim)
  console.log(`gift ${String(claim.giftId).padStart(2)}  ${short(claim.recipient)}  block ${claim.block}  ${claim.txHash}${known === undefined ? '' : '  (matches the README)'}`)
}

if (claims.length !== Number(throughGiftId) || new Set(claims.map((claim) => claim.giftId)).size !== claims.length) {
  stop(`found ${claims.length} claims for ${throughGiftId} gifts.`)
}
const history = { chainId: 56, vault, throughGiftId: Number(throughGiftId), scannedThroughBlock: Number(readBlock), claims }
mkdirSync(dirname(OUT), { recursive: true })
writeFileSync(OUT, `${JSON.stringify(history, null, 2)}\n`)
console.log(`Wrote ${claims.length} claims through block ${readBlock} to chains/bnb/deployments/claims-history.json`)
