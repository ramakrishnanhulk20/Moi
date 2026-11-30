// Not covered here: a real vault's reads, the page that calls recovery on load, or what the page does with each
// answer (finishMaking, dropMaking). These tests prove the decision itself, with the chain's reads stood in for:
// a used key is matched to its gift by key and sender together, an unused key is let go only once its time to
// land and the margin after it have passed, the key's use is read at the block whose time it is judged against, and
// no failed or odd read ever lets a key go.
import type { Address, Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { KEY_DROP_MARGIN_SECONDS, RECOVERY_WALK_MOST, recoverBuy, type BuyRecoveryReads, type ChainBlock, type GiftSeen } from '../src/lib/buyRecovery.ts'
import type { MakingGift } from '../src/lib/sentGifts.ts'

const VAULT: Address = '0x7a3B6D2f5C1e8A4D9B0C6e2f1A5D8c3b7E9f4a21'
const SENDER: Address = '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c'
const STRANGER: Address = '0x2FbE5d18a830ABF220ccf3c4E74253Ef91496B41'
const KEY: Hex = `0x${'c1'.repeat(32)}`
const KEY_ADDRESS = privateKeyToAddress(KEY)
const OTHER_KEY_ADDRESS = privateKeyToAddress(`0x${'d2'.repeat(32)}`)
const LANDS_BEFORE = 1_795_000_900
const BLOCK = 40_000_123n

// The latest block as the clock read answers it: its number and its time, from one block.
const at = (seconds: number | bigint, number = BLOCK): ChainBlock => ({ number, timestamp: BigInt(seconds) })

const MAKING: MakingGift = {
  chainId: 8453,
  vault: VAULT,
  sender: SENDER,
  claimKey: KEY,
  firstId: '10',
  stock: '0xb20000000000000000000078ee7ce2fE4908108C',
  ticker: 'AAPL',
  name: 'Apple',
  usdcIn: '5000000',
  people: 1,
  expiry: '1795604800',
  note: '0x',
  madeAt: 1_795_000_000,
  stage: 'started',
  stoppedAt: null,
  landsBefore: LANDS_BEFORE,
  batch: true,
}

// A vault whose gifts are `gifts`, keyed by id, with `next` as its next gift id.
function vault(gifts: ReadonlyMap<bigint, GiftSeen>, next: bigint, used = true): BuyRecoveryReads & { asked: bigint[]; keyBlocks: unknown[] } {
  const asked: bigint[] = []
  const keyBlocks: unknown[] = []
  return {
    asked,
    keyBlocks,
    keyUsed: async (where, key, blockNumber) => {
      keyBlocks.push(blockNumber)
      return where === VAULT && key === KEY_ADDRESS && used
    },
    nextGiftId: async () => next,
    giftAt: async (_at, id) => {
      asked.push(id)
      return gifts.get(id) ?? null
    },
  }
}

describe('recoverBuy', () => {
  it('recovery finds the gift for this key and sender only', async () => {
    const gifts = new Map<bigint, GiftSeen>([
      [14n, { sender: STRANGER, claimKey: KEY_ADDRESS }],
      [13n, { sender: SENDER, claimKey: OTHER_KEY_ADDRESS }],
      [12n, { sender: SENDER, claimKey: KEY_ADDRESS }],
      [11n, { sender: SENDER, claimKey: KEY_ADDRESS }],
    ])
    expect(await recoverBuy(MAKING, vault(gifts, 15n), at(LANDS_BEFORE + 1))).toEqual({ kind: 'found', giftId: 12n })
    const lower = new Map(gifts)
    lower.delete(12n)
    lower.delete(11n)
    // The key shows as used but no gift from this sender carries it: never read as "no gift".
    expect(await recoverBuy(MAKING, vault(lower, 15n), at(LANDS_BEFORE + 1))).toEqual({ kind: 'unknown' })
  })

  it('recovery never drops on a read failure', async () => {
    const late = at(LANDS_BEFORE + 301)
    const fails = async (): Promise<never> => {
      throw new Error('The chain did not answer.')
    }
    const healthy = vault(new Map(), 15n, false)
    expect(await recoverBuy(MAKING, { ...healthy, keyUsed: fails }, late)).toEqual({ kind: 'unknown' })
    const used = vault(new Map([[12n, { sender: SENDER, claimKey: KEY_ADDRESS }]]), 15n)
    expect(await recoverBuy(MAKING, { ...used, nextGiftId: fails }, late)).toEqual({ kind: 'unknown' })
    expect(await recoverBuy(MAKING, { ...used, giftAt: fails }, late)).toEqual({ kind: 'unknown' })
    // Answers that are not what the read promises are failures too, and so is a block that is not one.
    expect(await recoverBuy(MAKING, healthy, { number: BLOCK, timestamp: LANDS_BEFORE + 301 } as unknown as ChainBlock)).toEqual({ kind: 'unknown' })
    expect(await recoverBuy(MAKING, healthy, { number: undefined, timestamp: BigInt(LANDS_BEFORE + 301) } as unknown as ChainBlock)).toEqual({ kind: 'unknown' })
    const odd = (value: unknown) => async () => value as never
    expect(await recoverBuy(MAKING, { ...healthy, keyUsed: odd('false') }, late)).toEqual({ kind: 'unknown' })
    expect(await recoverBuy(MAKING, { ...used, nextGiftId: odd(15) }, late)).toEqual({ kind: 'unknown' })
    expect(await recoverBuy(MAKING, { ...used, giftAt: odd({ sender: 'nobody', claimKey: KEY_ADDRESS }) }, late)).toEqual({ kind: 'unknown' })
  })

  it('recovery drops an unused key past landsBefore and the margin', async () => {
    const unused = vault(new Map(), 15n, false)
    expect(await recoverBuy(MAKING, unused, at(LANDS_BEFORE + 301))).toEqual({ kind: 'drop' })
    expect(await recoverBuy(MAKING, unused, at(LANDS_BEFORE))).toEqual({ kind: 'waiting' })
    const { landsBefore: _gone, ...noDeadline } = MAKING
    expect(await recoverBuy(noDeadline, unused, at(LANDS_BEFORE + 10_000))).toEqual({ kind: 'waiting' })
  })

  it('an unused key waits KEY_DROP_MARGIN_SECONDS past landsBefore before it is dropped', async () => {
    expect(KEY_DROP_MARGIN_SECONDS).toBe(300n)
    const unused = vault(new Map(), 15n, false)
    const due = { ...MAKING, landsBefore: 1_000 }
    // One second past the deadline, with the time from one node and the key read from another, is not proof.
    expect(await recoverBuy(due, unused, at(1_001))).toEqual({ kind: 'waiting' })
    expect(await recoverBuy(due, unused, at(1_300))).toEqual({ kind: 'waiting' })
    expect(await recoverBuy(due, unused, at(1_301))).toEqual({ kind: 'drop' })
  })

  it("reads the key's use at the block whose time it is judged against", async () => {
    const unused = vault(new Map(), 15n, false)
    expect(await recoverBuy(MAKING, unused, at(LANDS_BEFORE + 301, 40_000_777n))).toEqual({ kind: 'drop' })
    const used = vault(new Map([[12n, { sender: SENDER, claimKey: KEY_ADDRESS }]]), 15n)
    expect(await recoverBuy(MAKING, used, at(LANDS_BEFORE + 1, 40_000_778n))).toEqual({ kind: 'found', giftId: 12n })
    expect([...unused.keyBlocks, ...used.keyBlocks]).toEqual([40_000_777n, 40_000_778n])
  })

  it('answers unknown for a record with no vault, and reads at most the walk limit', async () => {
    const { vault: _none, ...noVault } = MAKING
    expect(await recoverBuy(noVault, vault(new Map(), 15n, false), at(LANDS_BEFORE + 301))).toEqual({ kind: 'unknown' })
    const busy = vault(new Map(), 10_000n)
    expect(await recoverBuy({ ...MAKING, firstId: '1' }, busy, at(0))).toEqual({ kind: 'unknown' })
    expect(BigInt(busy.asked.length)).toBe(RECOVERY_WALK_MOST)
    expect(busy.asked[0]).toBe(9_999n)
    expect(new Set(busy.asked).size).toBe(busy.asked.length)
  })
})
