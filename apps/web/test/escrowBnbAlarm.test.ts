// Not covered here: a real BNB logs endpoint and the real store. A fake node answers eth_getLogs for exactly the blocks
// it is asked about, with logs encoded from the vault's own ABI, and a fake store runs a copy of the cursor and
// signature log scripts, so this proves which blocks the alarm reads and that a purchase it reads is held to the log,
// not how publicnode answers; boot-live.mjs runs one eth_getLogs over the vault's first 5,000 blocks.
import { encodeAbiParameters, encodeEventTopics, getAddress, keccak256, toHex, zeroAddress, type AbiParameter, type Address, type Hex } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SCRIPTS, type Store, type StoreRedis } from '@moi/base/store'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { currentVault } from '@moi/escrow/registry'
import { ALARM_CONFIRMATIONS, bnbAlarmReads, type AlarmLogReader } from '../src/server/escrow/bnbAlarm.ts'
import { alarmCursorKey, alarmKey, runPurchaseAlarm } from '../src/server/escrow/purchaseAlarm.ts'
import { SIGNATURE_LOG_SCRIPTS, signatureLog } from '../src/server/escrow/signatureLog.ts'

vi.mock('server-only', () => ({}))

afterEach(() => {
  vi.restoreAllMocks()
})

const VAULT = currentVault(56)?.address as Address
const LATEST = 136_600_000n
const NVDAB = getAddress('0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436')
const PAYER = getAddress('0xe32ED9B9FD52C156856Dea37F65D04F13363F898')
const CLAIM_KEY = getAddress('0x894AC2C302e34f0149c4902e605FE93C29C7eea9')

class FakeRedis {
  readonly strings = new Map<string, string>()

  async get(key: string): Promise<string | null> {
    return this.strings.get(key) ?? null
  }

  async set(key: string, value: string, options?: { nx?: boolean }): Promise<'OK' | null> {
    if (options?.nx === true && this.strings.has(key)) return null
    this.strings.set(key, value)
    return 'OK'
  }

  async eval(script: string, keys: string[], args: string[]): Promise<unknown> {
    const [key = ''] = keys
    const [value = ''] = args
    if (script === SIGNATURE_LOG_SCRIPTS.page) return ['0', []]
    if (script === SCRIPTS.cursor) {
      const current = this.strings.get(key)
      if (current === undefined || BigInt(value) > BigInt(current)) this.strings.set(key, value)
      return this.strings.get(key) ?? null
    }
    throw new Error('The fake store does not know this script.')
  }
}

function vaultLog(eventName: 'GiftCreated' | 'GiftBought', args: Record<string, unknown>, blockNumber: bigint, transactionHash: Hex) {
  const item = bStockGiftVaultAbi.find((entry) => entry.type === 'event' && entry.name === eventName)
  if (item === undefined || item.type !== 'event') throw new Error(`no event ${eventName}`)
  const plain: AbiParameter[] = item.inputs.filter((input) => !input.indexed)
  return {
    address: VAULT.toLowerCase(),
    topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName, args: args as never }),
    data: encodeAbiParameters(plain, plain.map((input) => args[input.name ?? ''])),
    blockNumber: toHex(blockNumber),
    transactionHash,
    logIndex: '0x0',
    removed: false,
  }
}

// One purchase: its GiftCreated and GiftBought in one transaction, in block `blockNumber`.
function purchase(giftId: bigint, blockNumber: bigint) {
  const tx = keccak256(toHex(`purchase ${giftId}`))
  return [
    vaultLog('GiftCreated', { giftId, token: NVDAB, sender: PAYER, claimKey: CLAIM_KEY, amountPerSlot: 6_000n, slots: 1, opensAt: 0n, expiry: 1_800_000_000n, gateToken: zeroAddress, gateMin: 0n }, blockNumber, tx),
    vaultLog('GiftBought', { giftId, payer: PAYER, amountIn: 10n ** 18n, received: 6_000n, remainder: 0n }, blockNumber, tx),
  ]
}

describe('the BNB purchase alarm', () => {
  it('the alarm reads only up to fifteen blocks behind the latest', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const logs = [...purchase(41n, LATEST - 50n), ...purchase(42n, LATEST - 10n)]
    const asked: Array<{ from: bigint; to: bigint }> = []
    const client = {
      chain: { id: 56 },
      getChainId: async () => 56,
      getBlockNumber: async () => LATEST,
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ number: blockNumber, timestamp: 1_796_000_000n + blockNumber - LATEST }),
      request: async ({ params }: { params: [{ fromBlock: Hex; toBlock: Hex }] }) => {
        const from = BigInt(params[0].fromBlock)
        const to = BigInt(params[0].toBlock)
        asked.push({ from, to })
        return logs.filter((log) => BigInt(log.blockNumber) >= from && BigInt(log.blockNumber) <= to)
      },
    } as unknown as AlarmLogReader
    const redis = new FakeRedis()
    const store: Store = { redis: redis as unknown as StoreRedis, prefix: 'moi:test:' }
    redis.strings.set(alarmCursorKey(store, 56, VAULT), String(LATEST - 100n))

    const reads = bnbAlarmReads(client, VAULT)
    expect(await reads.latestBlock()).toBe(LATEST - ALARM_CONFIRMATIONS)
    const result = await runPurchaseAlarm({ chainId: 56, vault: VAULT, ...reads, store, signatureLog: signatureLog(store) })

    expect(asked).toEqual([{ from: LATEST - 100n, to: LATEST - 15n }])
    expect(result).toMatchObject({ kind: 'scanned', toBlock: LATEST - 15n, purchases: 1, caughtUp: true, unlogged: [{ giftId: 41n, payer: PAYER, reason: 'not_logged' }] })
    expect(redis.strings.get(alarmCursorKey(store, 56, VAULT))).toBe(String(LATEST - 14n))
    expect(redis.strings.has(alarmKey(store, 56, VAULT))).toBe(true)
  })
})
