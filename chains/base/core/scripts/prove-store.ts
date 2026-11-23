// Proves the store against the real Upstash database: one person one slot, one mailbox one slot, approvals
// recorded only by the slot holder, slots released or kept by reading Base Sepolia, locks that refuse a second
// taker, report their own expiry and can be given up early, the per-identity rate limit, a wrong token refused,
// never read as success, never more live approvals than slots left, a value verdict stored once, lapsed
// approvals kept on record past their slot's release, an unsent approval deleted so its slot is free, and the
// relayer's day spend reserved at the worst case then settled to the real cost, with its last send on record.
// Every key lives under moi:test:<runId>: and is deleted at the end, then a scan shows none left.
// It reads UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN and BASE_SEPOLIA_RPC from the project .env, in
// memory only, and prints results, never a URL or a token.
// Run: npm exec -w chains/base/core -- tsx scripts/prove-store.ts
import { randomBytes } from 'node:crypto'
import { Redis } from '@upstash/redis'
import { isAddressEqual, parseEventLogs, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { z } from 'zod'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import { assertChainId, makePublicClient } from '../src/chain.ts'
import { loadSepoliaDeployment } from '../src/deployment.ts'
import { loadStoreEnv, type StoreEnv } from '../src/env.ts'
import { checkLimits, makeLimiters } from '../src/ratelimit.ts'
import {
  addDaySpend,
  dropApproval,
  dropReservation,
  giveBackDaySpend,
  makeStore,
  noteLapses,
  readDaySpend,
  readGiftVerdict,
  readLapses,
  readRelayerLastSend,
  recordApproval,
  releaseSlot,
  reserveSlot,
  withLock,
  writeGiftVerdict,
  writeRelayerLastSend,
  type LapseRecord,
} from '../src/store.ts'
import { GiftState, readGift, readHasClaimed } from '../src/vault.ts'
import { readProjectEnv } from './project-env.ts'

const SEPOLIA = 84532
// The gift the relayer claimed for its recipient in the first run of prove-core-sepolia, and that claim's
// transaction (block 59,508,991, relayer to vault), confirmed by a clean re-run.
const CLAIMED_GIFT_ID = 46n
const CLAIM_TX_GIFT_46: Hex = '0xa028249c0ab7ed4934bf2bda81252c42683802dc5580d2ac401069e00b832a7c'
const TEST_CLIENT_KEY = '192.0.2.1'

let failures = 0
function expectLine(label: string, expected: unknown, actual: unknown): void {
  const ok = JSON.stringify(expected) === JSON.stringify(actual)
  if (!ok) failures += 1
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const identity = (): Hex => toHex(randomBytes(32))
const nonce = (): string => randomBytes(16).toString('hex')
const freshAddress = (): Address => privateKeyToAccount(generatePrivateKey()).address

// Only this script uses SCAN, DEL and raw reads of the store's own keys, so they go through their own client
// rather than widening the store's interface.
function adminRedis(env: StoreEnv): Redis {
  return new Redis({
    url: env.UPSTASH_REDIS_REST_URL,
    token: env.UPSTASH_REDIS_REST_TOKEN,
    automaticDeserialization: false,
    enableAutoPipelining: false,
    signal: () => AbortSignal.timeout(10_000),
  })
}

const rawGet = (env: StoreEnv, key: string) => adminRedis(env).get(key)

// Deletes every key under the run's prefix and returns how many a final scan still finds.
async function sweep(env: StoreEnv, prefix: string): Promise<{ deleted: number; left: number }> {
  const admin = adminRedis(env)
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
  const source = readProjectEnv()
  const storeEnv = loadStoreEnv(source)
  const rpc = z.url({ protocol: /^https$/ }).safeParse(source.BASE_SEPOLIA_RPC)
  if (!rpc.success) throw new Error('Environment variable missing or malformed: BASE_SEPOLIA_RPC.')
  const client = makePublicClient('base-sepolia', rpc.data)
  await assertChainId(client, SEPOLIA)
  const { vault } = loadSepoliaDeployment()

  const runId = randomBytes(6).toString('hex')
  const prefix = `moi:test:${runId}:`
  const store = makeStore(storeEnv, { prefix })
  console.log('Moi store against the real Upstash database')
  console.log(`  run ${runId}: every key under ${prefix}; vault ${vault} on Base Sepolia`)

  try {
    await run(store, client, vault, storeEnv, prefix)
  } finally {
    const { deleted, left } = await sweep(storeEnv, prefix)
    console.log('\nCleanup')
    console.log(`  deleted ${deleted} key(s) under ${prefix}`)
    expectLine(`final scan for ${prefix}*`, 0, left)
  }

  if (failures > 0) {
    console.log(`\nprove-store: ${failures} line(s) did not match.`)
    process.exitCode = 1
    return
  }
  console.log('\nprove-store: every line matched.')
}

async function run(
  store: ReturnType<typeof makeStore>,
  client: ReturnType<typeof makePublicClient>,
  vault: Address,
  storeEnv: StoreEnv,
  prefix: string,
): Promise<void> {
  const latest = await client.getBlock({ blockTag: 'latest' })
  const chainNow = latest.timestamp
  console.log(`  chain time ${chainNow} at block ${latest.number}`)
  const gift = { chainId: SEPOLIA, vault, giftId: CLAIMED_GIFT_ID }

  console.log('\n1. One person, one slot (gift 46, fresh identities and recipients made in memory)')
  const [first, second, third] = [identity(), identity(), identity()]
  const [firstWallet, secondWallet] = [freshAddress(), freshAddress()]
  const firstNonce = nonce()
  const firstSlot = { ...gift, identityHash: first, recipient: firstWallet, nonce: firstNonce }
  expectLine('first identity reserves', 'reserved', await reserveSlot(store, firstSlot))
  expectLine('first identity asks again, same nonce', 'held', await reserveSlot(store, firstSlot))
  expectLine(
    'second identity, its own recipient',
    'reserved',
    await reserveSlot(store, { ...gift, identityHash: second, recipient: secondWallet, nonce: nonce() }),
  )
  expectLine(
    "third identity naming the first one's recipient",
    'recipient_taken',
    await reserveSlot(store, { ...gift, identityHash: third, recipient: firstWallet, nonce: nonce() }),
  )
  expectLine(
    'first identity with a different nonce',
    'taken_by_identity',
    await reserveSlot(store, { ...firstSlot, nonce: nonce() }),
  )

  console.log('\n1b. One mailbox, one slot (two fresh identities under one mailbox hash)')
  const mailbox = toHex(randomBytes(32))
  const [onePerson, sameMailbox] = [identity(), identity()]
  const mailboxSlot = { ...gift, identityHash: onePerson, recipient: freshAddress(), nonce: nonce(), emailHash: mailbox }
  const mailboxKey = `${prefix}{g:${SEPOLIA}:${vault.toLowerCase()}:${CLAIMED_GIFT_ID}}:em:${mailbox}`
  expectLine('first identity on the mailbox reserves', 'reserved', await reserveSlot(store, mailboxSlot))
  expectLine(
    'second identity on the same mailbox, its own recipient',
    'taken_by_identity',
    await reserveSlot(store, { ...gift, identityHash: sameMailbox, recipient: freshAddress(), nonce: nonce(), emailHash: mailbox }),
  )
  expectLine('dropReservation under that mailbox', 'dropped', await dropReservation(store, mailboxSlot))
  expectLine('the mailbox pointer is gone with the slot', null, await rawGet(storeEnv, mailboxKey))
  expectLine(
    'the second identity may reserve now',
    'reserved',
    await reserveSlot(store, { ...gift, identityHash: sameMailbox, recipient: freshAddress(), nonce: nonce(), emailHash: mailbox }),
  )

  console.log('\n2. Approvals are recorded only by the slot holder')
  const entry = {
    ...gift,
    identityHash: first,
    deadline: chainNow + 300n,
    path: 'relayer' as const,
    approvalHash: toHex(randomBytes(32)),
    declarationHash: toHex(randomBytes(32)),
    country: 'DE',
    at: chainNow,
    slotsLeft: 10,
    readBlock: latest.number,
  }
  expectLine('recordApproval with a wrong nonce', 'not_holder', await recordApproval(store, { ...entry, nonce: nonce() }))
  expectLine('recordApproval with the holder nonce', 'recorded', await recordApproval(store, { ...entry, nonce: firstNonce }))

  console.log('\n3. releaseSlot reads Base Sepolia')
  const onChain = await readGift(client, vault, CLAIMED_GIFT_ID)
  const claimedBy = await findClaimRecipient(client, vault)
  const neverClaimed = onChain.sender
  const [claimedFlag, neverFlag] = await Promise.all([
    readHasClaimed(client, vault, CLAIMED_GIFT_ID, claimedBy.recipient),
    readHasClaimed(client, vault, CLAIMED_GIFT_ID, neverClaimed),
  ])
  console.log(`  gift 46 read from the vault: state ${onChain.state} (2 is Claimed), sender ${onChain.sender}`)
  console.log(`  GiftClaimed for gift 46: recipient ${claimedBy.recipient}, tx ${claimedBy.tx} in block ${claimedBy.block}`)
  console.log(`  hasClaimed(46, claimed recipient) ${claimedFlag}; hasClaimed(46, gift sender) ${neverFlag}`)
  if (onChain.state !== GiftState.Claimed || isAddressEqual(claimedBy.recipient, neverClaimed)) {
    throw new Error('Gift 46 is not the claimed gift this proof expects.')
  }

  // Both records carry an approval whose deadline passed a minute ago, so only the chain decides.
  const passed = {
    deadline: chainNow - 60n,
    at: chainNow - 360n,
    path: 'relayer' as const,
    country: 'DE',
    slotsLeft: 10,
    readBlock: latest.number,
  }
  async function slotWithPassedApproval(recipient: Address): Promise<{ identityHash: Hex; nonce: string }> {
    const holder = { identityHash: identity(), nonce: nonce() }
    const reserved = await reserveSlot(store, { ...gift, ...holder, recipient })
    const recorded = await recordApproval(store, {
      ...gift,
      ...holder,
      ...passed,
      approvalHash: toHex(randomBytes(32)),
      declarationHash: toHex(randomBytes(32)),
    })
    if (reserved !== 'reserved' || recorded !== 'recorded') throw new Error(`Set-up failed: ${reserved}, ${recorded}.`)
    return holder
  }
  const releasedHolder = await slotWithPassedApproval(neverClaimed)
  const nowForRelease = (await client.getBlock({ blockTag: 'latest' })).timestamp
  expectLine(
    'releaseSlot, recipient never claimed gift 46, deadline passed',
    'released',
    await releaseSlot(store, client, { ...gift, identityHash: releasedHolder.identityHash }, nowForRelease),
  )
  expectLine(
    'the same identity can reserve again after release',
    'reserved',
    await reserveSlot(store, { ...gift, identityHash: releasedHolder.identityHash, recipient: neverClaimed, nonce: nonce() }),
  )
  const claimedHolder = await slotWithPassedApproval(claimedBy.recipient)
  expectLine(
    "releaseSlot, gift 46's real recipient, who claimed",
    'claimed',
    await releaseSlot(store, client, { ...gift, identityHash: claimedHolder.identityHash }, nowForRelease),
  )
  expectLine(
    'the claimed identity cannot reserve gift 46 again',
    'taken_by_identity',
    await reserveSlot(store, { ...gift, identityHash: claimedHolder.identityHash, recipient: claimedBy.recipient, nonce: nonce() }),
  )

  console.log('\n4. Locks')
  const twice = await Promise.all(
    ['first', 'second'].map((who) =>
      withLock(store, 'prove-twice', 10_000, async () => {
        await sleep(1_500)
        return who
      }),
    ),
  )
  expectLine(
    'two takers at once: how many ran, how many were busy',
    { ran: 1, busy: 1 },
    {
      ran: twice.filter((r) => r.ran).length,
      busy: twice.filter((r) => !r.ran && r.reason === 'busy').length,
    },
  )
  const expiring = await withLock(store, 'prove-expiry', 1_000, async (stillHeld) => {
    const before = await stillHeld()
    await sleep(1_600)
    return { before, after: await stillHeld() }
  })
  expectLine(
    'a 1 s lock held for 1.6 s: stillHeld before and after, and lost',
    { ran: true, value: { before: true, after: false }, lost: true },
    expiring,
  )
  const early = await withLock(store, 'prove-early', 10_000, async (stillHeld, release) => {
    const released = await release()
    const next = await withLock(store, 'prove-early', 10_000, async () => 'next taker ran')
    return { released, heldAfter: await stillHeld(), next: next.ran }
  })
  expectLine(
    'release() inside fn: the lock is free for the next taker at once, and nothing is lost',
    { ran: true, value: { released: true, heldAfter: false, next: true }, lost: false },
    early,
  )

  console.log('\n5. Per-identity limit, 10 a minute')
  const limiters = makeLimiters(store, new Map())
  const limited = identity()
  // The library's sliding window weighs the previous minute by a rounded-down share, so a burst that crosses a
  // minute boundary can let an eleventh check through. Start the burst early in a minute so it ends inside it.
  const msIntoMinute = Date.now() % 60_000
  if (msIntoMinute > 45_000) await new Promise((resolve) => setTimeout(resolve, 60_000 - msIntoMinute + 1_000))
  const answers: string[] = []
  for (let i = 0; i < 11; i += 1) answers.push(await checkLimits(limiters, { clientKey: TEST_CLIENT_KEY, identityHash: limited }))
  expectLine('11 checks in a row', { ok: 10, limited: 1, last: 'limited' }, {
    ok: answers.filter((a) => a === 'ok').length,
    limited: answers.filter((a) => a === 'limited').length,
    last: answers[10],
  })

  console.log('\n6. A store with a wrong token')
  const wrong = makeStore({ ...storeEnv, UPSTASH_REDIS_REST_TOKEN: `wrong-${randomBytes(16).toString('hex')}` }, { prefix })
  expectLine(
    'reserveSlot',
    'store_unavailable',
    await reserveSlot(wrong, { ...gift, identityHash: identity(), recipient: freshAddress(), nonce: nonce() }),
  )
  expectLine(
    'checkLimits',
    'store_unavailable',
    await checkLimits(makeLimiters(wrong, new Map()), { clientKey: TEST_CLIENT_KEY, identityHash: identity() }),
  )

  console.log('\n7. Never more live approvals than slots left (gift 46 in its own key space, so no pointer from step 3 is in the way)')
  const livePrefix = `${prefix}live:`
  const liveStore = makeStore(storeEnv, { prefix: livePrefix })
  const at7 = await client.getBlock({ blockTag: 'latest' })
  const T = at7.timestamp
  const holder = async (recipient: Address) => {
    const h = { identityHash: identity(), nonce: nonce() }
    if ((await reserveSlot(liveStore, { ...gift, ...h, recipient })) !== 'reserved') throw new Error('Set-up failed: reserve.')
    return h
  }
  const approve = (h: { identityHash: Hex; nonce: string }, more: Record<string, unknown> = {}) =>
    recordApproval(liveStore, {
      ...gift,
      ...h,
      deadline: T + 300n,
      path: 'wallet',
      approvalHash: toHex(randomBytes(32)),
      declarationHash: toHex(randomBytes(32)),
      country: 'DE',
      at: T,
      slotsLeft: 2,
      readBlock: at7.number,
      ...more,
    })
  const [x, y, z] = [await holder(claimedBy.recipient), await holder(freshAddress()), await holder(freshAddress())]
  const xHash = toHex(randomBytes(32))
  expectLine('first approval, 2 slots left', 'recorded', await approve(x, { approvalHash: xHash }))
  expectLine('second approval', 'recorded', await approve(y))
  expectLine('a third while two can still land', 'gift_full', await approve(z))
  expectLine(
    "releaseSlot for the first, whose recipient is gift 46's real claimer",
    'claimed',
    await releaseSlot(liveStore, client, { ...gift, identityHash: x.identityHash }, T),
  )
  const liveKey = `${livePrefix}{g:${SEPOLIA}:${vault.toLowerCase()}:${CLAIMED_GIFT_ID}}:live`
  const admin = adminRedis(storeEnv)
  const marked = String(await admin.hget(liveKey, xHash))
  const seenAt = BigInt(marked.split(':')[1] ?? '0')
  expectLine('its live entry carries its deadline and the block the claim was seen at', true, marked === `${T + 300n}:${seenAt}` && seenAt >= at7.number)
  expectLine('the third again, slots read one block before that mark', 'gift_full', await approve(z, { readBlock: seenAt - 1n }))
  expectLine('the third again, slots read at the block of that mark', 'recorded', await approve(z, { readBlock: seenAt }))
  const w = await holder(freshAddress())
  expectLine(
    'a fourth decided after every deadline above',
    'recorded',
    await approve(w, { at: T + 301n, deadline: T + 601n, slotsLeft: 1 }),
  )
  expectLine('entries left in the live set: only the fourth', 1, await admin.hlen(liveKey))

  console.log('\n8. A value verdict is stored once')
  const kept = '{"kind":"refuse","reason":"not_a_launch_stock","detail":"prove store"}'
  expectLine('writeGiftVerdict', 'written', await writeGiftVerdict(store, gift, kept))
  expectLine(
    'a different verdict for the same gift',
    'different',
    await writeGiftVerdict(store, gift, '{"kind":"refuse","reason":"price_refused","detail":"stale"}'),
  )
  expectLine('readGiftVerdict', kept, await readGiftVerdict(store, gift))

  console.log('\n9. Lapses and an approval that never left the server (gift 46 in its own key space)')
  const lapseStore = makeStore(storeEnv, { prefix: `${prefix}lapse:` })
  const lapseTag = `${prefix}lapse:{g:${SEPOLIA}:${vault.toLowerCase()}:${CLAIMED_GIFT_ID}}`
  const at9 = await client.getBlock({ blockTag: 'latest' })
  const T9 = at9.timestamp
  const shown = (r: LapseRecord | 'store_unavailable') => (typeof r === 'object' ? { count: r.count, lastDeadline: r.lastDeadline.toString() } : r)
  const held = async (recipient: Address, deadline: bigint, at: bigint) => {
    const h = { identityHash: identity(), nonce: nonce() }
    const approvalHash = toHex(randomBytes(32))
    const reserved = await reserveSlot(lapseStore, { ...gift, ...h, recipient })
    const recorded = await recordApproval(lapseStore, {
      ...gift,
      ...h,
      deadline,
      at,
      path: 'wallet',
      approvalHash,
      declarationHash: toHex(randomBytes(32)),
      country: 'DE',
      slotsLeft: 10,
      readBlock: at9.number,
    })
    if (reserved !== 'reserved' || recorded !== 'recorded') throw new Error(`Set-up failed: ${reserved}, ${recorded}.`)
    return { ...h, approvalHash, recipient }
  }
  const lapser = await held(neverClaimed, T9 - 60n, T9 - 360n)
  const lapserRef = { ...gift, identityHash: lapser.identityHash }
  expectLine('readLapses before any lapse', { count: 0, lastDeadline: '0' }, shown(await readLapses(lapseStore, lapserRef)))
  expectLine(
    'noteLapses: the deadline passed a minute ago and hasClaimed(46, gift sender) is false',
    'noted',
    await noteLapses(lapseStore, client, lapserRef, T9),
  )
  expectLine('noteLapses again', 'noted', await noteLapses(lapseStore, client, lapserRef, T9))
  expectLine('readLapses: one lapse, at that deadline', { count: 1, lastDeadline: (T9 - 60n).toString() }, shown(await readLapses(lapseStore, lapserRef)))
  expectLine('the slot itself is still held and pending', 'pending', String(await admin.hget(`${lapseTag}:id:${lapser.identityHash}`, 'status')))
  expectLine('releaseSlot on it', 'released', await releaseSlot(lapseStore, client, lapserRef, T9))
  expectLine('the lapse record outlives the slot', { count: 1, lastDeadline: (T9 - 60n).toString() }, shown(await readLapses(lapseStore, lapserRef)))

  const moved = await held(neverClaimed, T9 - 30n, T9 - 330n)
  const movedRef = { ...gift, identityHash: moved.identityHash }
  expectLine("releaseSlot on a second holder's lapsed slot, never noted before", 'released', await releaseSlot(lapseStore, client, movedRef, T9))
  expectLine('releaseSlot kept that approval as a lapse', { count: 1, lastDeadline: (T9 - 30n).toString() }, shown(await readLapses(lapseStore, movedRef)))

  const claimer = await held(claimedBy.recipient, T9 - 60n, T9 - 360n)
  const claimerRef = { ...gift, identityHash: claimer.identityHash }
  expectLine("noteLapses for gift 46's real claimer", 'claimed', await noteLapses(lapseStore, client, claimerRef, T9))
  expectLine('no lapse is recorded for a claim', { count: 0, lastDeadline: '0' }, shown(await readLapses(lapseStore, claimerRef)))

  // A fresh key space with one slot left, so the unsent approval is the only thing that could hold it.
  const unsentStore = makeStore(storeEnv, { prefix: `${prefix}unsent:` })
  const unsentTag = `${prefix}unsent:{g:${SEPOLIA}:${vault.toLowerCase()}:${CLAIMED_GIFT_ID}}`
  const live1 = async (h: { identityHash: Hex; nonce: string }, recipient: Address, approvalHash: Hex) => {
    if ((await reserveSlot(unsentStore, { ...gift, ...h, recipient })) !== 'reserved') throw new Error('Set-up failed: reserve.')
    return recordApproval(unsentStore, {
      ...gift,
      ...h,
      deadline: T9 + 300n,
      at: T9,
      path: 'relayer',
      approvalHash,
      declarationHash: toHex(randomBytes(32)),
      country: 'DE',
      slotsLeft: 1,
      readBlock: at9.number,
    })
  }
  const unsent = { identityHash: identity(), nonce: nonce() }
  const unsentHash = toHex(randomBytes(32))
  const unsentWallet = freshAddress()
  expectLine('an approval recorded for the one slot left', 'recorded', await live1(unsent, unsentWallet, unsentHash))
  const nextPerson = { identityHash: identity(), nonce: nonce() }
  const nextWallet = freshAddress()
  expectLine('the next person, while it is live', 'gift_full', await live1(nextPerson, nextWallet, toHex(randomBytes(32))))
  await dropReservation(unsentStore, { ...gift, ...nextPerson, recipient: nextWallet })
  expectLine(
    'dropApproval for the unsent one',
    'dropped',
    await dropApproval(unsentStore, { ...gift, identityHash: unsent.identityHash, approvalHash: unsentHash, deadline: T9 + 300n }),
  )
  expectLine(
    'its live entry and its record are gone',
    [0, 0],
    [await admin.hexists(`${unsentTag}:live`, unsentHash), await admin.hexists(`${unsentTag}:ap:${unsent.identityHash}`, unsentHash)],
  )
  expectLine(
    'its reservation goes too',
    'dropped',
    await dropReservation(unsentStore, { ...gift, ...unsent, recipient: unsentWallet }),
  )
  expectLine('the next person now gets the slot', 'recorded', await live1(nextPerson, nextWallet, toHex(randomBytes(32))))

  console.log("\n10. The relayer's day spend and last send (a made-up day and relayer address under the run prefix)")
  // Wei figures shaped like a Base Sepolia claim, all past 2^53, so a rounded total would show.
  const day = '2001-01-01'
  const [worst, real] = [9_007_199_254_840_000n, 9_007_199_254_790_000n]
  expectLine('readDaySpend before anything', '0', String(await readDaySpend(store, SEPOLIA, day)))
  expectLine('two worst cases reserved, one after the other', [String(worst), String(2n * worst)], [
    String(await addDaySpend(store, SEPOLIA, day, worst)),
    String(await addDaySpend(store, SEPOLIA, day, worst)),
  ])
  expectLine(
    'the first send settles: its unused worst case given back',
    String(worst + real),
    String(await giveBackDaySpend(store, SEPOLIA, day, worst - real)),
  )
  expectLine('the second never went out: all of its worst case given back', String(real), String(await giveBackDaySpend(store, SEPOLIA, day, worst)))
  expectLine('the day holds exactly the real cost', String(real), String(await readDaySpend(store, SEPOLIA, day)))
  const relayer = freshAddress()
  const sentHash = toHex(randomBytes(32))
  const shownSend = (s: Awaited<ReturnType<typeof readRelayerLastSend>>) =>
    typeof s === 'object' ? { nonce: s.nonce.toString(), hash: s.hash } : String(s)
  expectLine('readRelayerLastSend before any send', 'undefined', shownSend(await readRelayerLastSend(store, SEPOLIA, relayer)))
  expectLine('writeRelayerLastSend', 'written', await writeRelayerLastSend(store, SEPOLIA, relayer, { nonce: 41n, hash: sentHash }))
  expectLine('read back as written', { nonce: '41', hash: sentHash }, shownSend(await readRelayerLastSend(store, SEPOLIA, relayer)))
}

/**
 * The recipient of gift 46, taken from the vault's own GiftClaimed event in the known claim transaction's
 * receipt. No block time is assumed anywhere. Throws unless the receipt succeeded and holds that event for
 * gift 46 from the vault.
 */
async function findClaimRecipient(
  client: ReturnType<typeof makePublicClient>,
  vault: Address,
): Promise<{ recipient: Address; tx: Hex; block: bigint }> {
  const receipt = await client.getTransactionReceipt({ hash: CLAIM_TX_GIFT_46 })
  if (receipt.status !== 'success') throw new Error(`The gift 46 claim transaction did not succeed: ${CLAIM_TX_GIFT_46}`)
  const log = parseEventLogs({ abi: giftVaultAbi, eventName: 'GiftClaimed', logs: receipt.logs }).find(
    (l) => isAddressEqual(l.address, vault) && l.args.giftId === CLAIMED_GIFT_ID,
  )
  if (log === undefined) throw new Error(`No GiftClaimed for gift 46 from the vault in ${CLAIM_TX_GIFT_46}.`)
  return { recipient: log.args.recipient, tx: CLAIM_TX_GIFT_46, block: receipt.blockNumber }
}

main().catch((error: unknown) => {
  const short = error instanceof Error ? (error as { shortMessage?: string }).shortMessage : undefined
  console.error(`prove-store: ${short ?? (error instanceof Error ? error.message : String(error))}`)
  process.exitCode = 1
})
