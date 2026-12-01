// Not covered here: a real wallet, the real chain or the real server. A gift cannot be sent for real until the
// vault is on a main network, and no test here stands in for that. These tests prove the page's own part of a
// send with stand-ins for the wallet, the chain, the server and the browser's storage: that the four calls are
// held against what the sender chose before any wallet sees them, that the key is saved first, the order of the
// steps on both kinds of wallet, what each way of stopping leaves the sender holding, and what becomes of a key
// whose gift was never finished.
import { swapRouterAbi } from '@moi/base/abi/aero'
import { giftVaultAbi } from '@moi/base/abi/giftVault'
import { AERO_SWAP_ROUTER, BASE_USDC } from '@moi/base/aero'
import { carriesBuilderCode, withBuilderCode, withoutBuilderCode } from '@moi/base/builderCode'
import { amountPerSlotFor, giftCallData } from '@moi/base/send'
import { LAUNCH_STOCKS } from '@moi/base/stocks'
import { GiftState, type Gift } from '@moi/base/vault'
import { decodeFunctionData, encodeFunctionData, erc20Abi, zeroAddress, type Address, type Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { bundleFault, type GiftIntent } from '../src/lib/sendCheck.ts'
import { BATCH_WINDOW, LEAST_ROOM, STOPPED_WAIT, settleMaking, type RecoveryIO } from '../src/lib/sendRecovery.ts'
import { signKeyProof, type GiftAsk, type GiftBundle, type GiftCall, type SendAnswer } from '../src/lib/sendRequest.ts'
import { applyEvent, newSheet, runSend, type BatchLanding, type Holding, type SendEvent, type SendPorts, type StopReason } from '../src/lib/sendRun.ts'
import { knowsVaultError, rowLabel, rowStateText, stopWords } from '../src/lib/sendWords.ts'
import type { MakingGift } from '../src/lib/sentGifts.ts'
import { backFaultWords, backRevertWords, sentChip, TAKE_BACK_WORDS } from '../src/lib/sentWords.ts'
import { closeCall, declineCall, finalOf, refundCall, takeBackWay } from '../src/lib/takeBack.ts'
import { walletFault } from '../src/lib/walletFault.ts'

const KEY: Hex = '0x00000000000000000000000000000000000000000000000000000000000000a1'
const OTHER_KEY: Hex = '0x00000000000000000000000000000000000000000000000000000000000000b2'
const VAULT: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const BUYER: Address = '0x1111111111111111111111111111111111111111'
const THIEF: Address = '0x2222222222222222222222222222222222222222'
const STOCK = LAUNCH_STOCKS[0]
if (STOCK === undefined) throw new Error('The launch list is empty.')
const USDC_IN = 25_000_000n
const EXPIRY = 1_800_604_800n
const NOW = 1_800_000_000n

async function intentFor(people: number, note: Hex = '0x'): Promise<GiftIntent> {
  return {
    buyer: BUYER,
    stock: STOCK!.token,
    usdcIn: USDC_IN,
    vault: VAULT,
    people,
    claimKeyAddress: privateKeyToAddress(KEY),
    expiry: EXPIRY,
    note,
    keyProof: await signKeyProof(KEY, 8453, VAULT, BUYER),
  }
}

type Tamper = Partial<{
  usdcSpender: Address
  usdcAllowance: bigint
  recipient: Address
  tokenOut: Address
  swapMinOut: bigint
  swapDeadline: bigint
  tickSpacing: number
  stockSpender: Address
  stockAllowance: bigint
  giftTo: Address
  claimKey: Address
  slots: number
  expiry: bigint
  opensAt: bigint
  gateToken: Address
  note: Hex
  keyProof: Hex
}>

// Built the way the server builds it: the purchase as quote.ts encodes it, the gift by send.ts's own giftCallData.
function bundleFor(intent: GiftIntent, minOut: bigint, deadline: bigint, tamper: Tamper = {}): GiftBundle {
  const amountPerSlot = amountPerSlotFor(minOut, intent.people)
  const total = amountPerSlot * BigInt(intent.people)
  const usdcAllow = withBuilderCode(encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [tamper.usdcSpender ?? AERO_SWAP_ROUTER, tamper.usdcAllowance ?? intent.usdcIn] }))
  const purchase = withBuilderCode(
    encodeFunctionData({
      abi: swapRouterAbi,
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: BASE_USDC,
          tokenOut: tamper.tokenOut ?? intent.stock,
          tickSpacing: tamper.tickSpacing ?? STOCK!.tickSpacing,
          recipient: tamper.recipient ?? intent.buyer,
          deadline: tamper.swapDeadline ?? deadline,
          amountIn: intent.usdcIn,
          amountOutMinimum: tamper.swapMinOut ?? minOut,
          sqrtPriceLimitX96: 0n,
        },
      ],
    }),
  )
  const made = giftCallData(
    {
      token: intent.stock,
      amountPerSlot,
      keyProof: tamper.keyProof ?? intent.keyProof,
      terms: {
        slots: tamper.slots ?? intent.people,
        claimKey: tamper.claimKey ?? intent.claimKeyAddress,
        opensAt: tamper.opensAt ?? 0n,
        expiry: tamper.expiry ?? intent.expiry,
        gateToken: tamper.gateToken ?? zeroAddress,
        gateMin: 0n,
        sealedNote: tamper.note ?? intent.note,
      },
    },
    tamper.stockSpender ?? intent.vault,
  )
  const stockAllow =
    tamper.stockAllowance === undefined ? made.approve : withBuilderCode(encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [intent.vault, tamper.stockAllowance] }))
  return {
    deadline,
    amountOut: (minOut * 100n) / 99n,
    minOut,
    amountPerSlot,
    slots: intent.people,
    total,
    calls: [
      { to: BASE_USDC, data: usdcAllow, gas: 60_000n },
      { to: AERO_SWAP_ROUTER, data: purchase, gas: 400_000n },
      { to: intent.stock, data: stockAllow, gas: 70_000n },
      { to: tamper.giftTo ?? intent.vault, data: made.create, gas: 300_000n },
    ],
  }
}

describe('bundleFault', () => {
  it('passes the four calls the server builds for one friend and for a group', async () => {
    const one = await intentFor(1)
    expect(bundleFault(bundleFor(one, 7_185_800n, NOW + 300n), one)).toBeUndefined()
    const seven = await intentFor(7, '0x1234')
    expect(bundleFault(bundleFor(seven, 7_185_800n, NOW + 300n), seven)).toBeUndefined()
  })

  it.each<[string, Tamper, string]>([
    ['a USDC allowance to someone other than the exchange', { usdcSpender: THIEF }, 'usdc_allowance'],
    ['a USDC allowance for more than the gift costs', { usdcAllowance: USDC_IN + 1n }, 'usdc_allowance'],
    ['a purchase paid out to another wallet', { recipient: THIEF }, 'purchase_recipient'],
    ['a purchase of a different token', { tokenOut: LAUNCH_STOCKS[1]!.token }, 'purchase_tokens'],
    ['a purchase that accepts less than the answer promised', { swapMinOut: 1n }, 'purchase_amounts'],
    ['a purchase with another time limit', { swapDeadline: NOW + 9_999n }, 'purchase_deadline'],
    ['a purchase through another market for the same pair', { tickSpacing: 200 }, 'purchase_market'],
    ['a stock allowance to someone other than the vault', { stockSpender: THIEF }, 'stock_allowance'],
    ['a stock allowance for more than the gift', { stockAllowance: 10n ** 30n }, 'stock_allowance'],
    ['a gift made somewhere other than the vault', { giftTo: THIEF }, 'gift_target'],
    ['a gift sealed with a key this browser did not make', { claimKey: privateKeyToAddress(OTHER_KEY) }, 'gift_key'],
    ['a gift for more people, with the allowance grown to match', { slots: 2 }, 'stock_allowance'],
    ['a gift for more people behind the right allowance', { slots: 2, stockAllowance: 7_185_800n }, 'gift_size'],
    ['a gift with another expiry', { expiry: EXPIRY + 1n }, 'gift_times'],
    ['a gift that opens later', { opensAt: NOW + 60n }, 'gift_times'],
    ['a gift only holders of some token can open', { gateToken: THIEF }, 'gift_gate'],
    ['a gift with another note', { note: '0xdead' }, 'gift_note'],
  ])('refuses %s', async (_, tamper, fault) => {
    const intent = await intentFor(1)
    expect(bundleFault(bundleFor(intent, 7_185_800n, NOW + 300n, tamper), intent)).toBe(fault)
  })

  it('refuses a key proof that is not this key speaking for this sender', async () => {
    const intent = await intentFor(1)
    const forThief = await signKeyProof(KEY, 8453, VAULT, THIEF)
    expect(bundleFault(bundleFor(intent, 7_185_800n, NOW + 300n, { keyProof: forThief }), intent)).toBe('gift_key')
  })

  it('refuses figures that do not add up, whatever the calls say', async () => {
    const intent = await intentFor(4)
    const good = bundleFor(intent, 7_185_800n, NOW + 300n)
    expect(bundleFault({ ...good, total: good.total + 1n }, intent)).toBe('total')
    expect(bundleFault({ ...good, slots: 5 }, intent)).toBe('people')
    expect(bundleFault({ ...good, minOut: good.minOut + 4n }, intent)).toBe('least')
    expect(bundleFault({ ...good, amountOut: good.minOut - 1n }, intent)).toBe('least')
  })

  it('refuses a fee limit of nothing or of far more than Moi ever sets', async () => {
    const intent = await intentFor(1)
    const good = bundleFor(intent, 7_185_800n, NOW + 300n)
    const withGas = (gas: bigint): GiftBundle => ({ ...good, calls: [good.calls[0], { ...good.calls[1], gas }, good.calls[2], good.calls[3]] })
    expect(bundleFault(withGas(0n), intent)).toBe('gas')
    expect(bundleFault(withGas(30_000_000n), intent)).toBe('gas')
  })

  it('refuses a call with bytes slipped in before the Builder Code, or with no Builder Code', async () => {
    const intent = await intentFor(1)
    const good = bundleFor(intent, 7_185_800n, NOW + 300n)
    const body = withoutBuilderCode(good.calls[3].data)
    if (body === undefined) throw new Error('The gift call has no Builder Code.')
    const padded: GiftCall = { ...good.calls[3], data: withBuilderCode(`${body}${'00'.repeat(32)}` as Hex) }
    expect(bundleFault({ ...good, calls: [good.calls[0], good.calls[1], good.calls[2], padded] }, intent)).toBe('gift_call')
    const bare: GiftCall = { ...good.calls[0], data: body }
    expect(bundleFault({ ...good, calls: [bare, good.calls[1], good.calls[2], good.calls[3]] }, intent)).toBe('usdc_call')
  })
})

const HASH = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`
const GIFT = { state: GiftState.Open } as Gift

type Script = Partial<{
  batch: boolean
  batchLanding: BatchLanding
  batchThrows: unknown
  oneThrowsAt: number
  oneThrows: unknown
  minedAt: Readonly<Record<number, 'reverted' | 'unknown'>>
  answer: SendAnswer
  held: bigint | undefined
  readBack: boolean
  keeps: boolean
  finishes: boolean
  clock: bigint | undefined
  nextIdThrows: boolean
  wallet: Address
}>

async function world(script: Script = {}, people = 1) {
  const intent = await intentFor(people)
  const ask: GiftAsk = { chainId: 8453, stock: STOCK!.token, usdcIn: USDC_IN, buyer: BUYER, people, claimKey: KEY, vault: VAULT, expiry: EXPIRY, note: '0x' }
  const shown = bundleFor(intent, 7_185_800n, NOW + 300n)
  const fresh = bundleFor(intent, 7_100_000n, NOW + 400n)
  const log: string[] = []
  const events: SendEvent[] = []
  let sent = 0
  const nameOf = (call: GiftCall) => {
    const from = [...shown.calls.map((entry, index) => [entry, `shown${index}`] as const), ...fresh.calls.map((entry, index) => [entry, `fresh${index}`] as const)]
    return from.find(([entry]) => entry === call)?.[1] ?? 'unknown'
  }
  const ports: SendPorts = {
    wallet: {
      address: script.wallet ?? BUYER,
      canBatch: async () => script.batch ?? false,
      sendBatch: async (calls, accepted) => {
        log.push(`batch:${calls.map(nameOf).join(',')}`)
        if (script.batchThrows !== undefined) throw script.batchThrows
        accepted()
        return script.batchLanding ?? { kind: 'landed', logs: [] }
      },
      sendOne: async (call) => {
        sent += 1
        log.push(`one:${nameOf(call)}`)
        if (script.oneThrowsAt === sent) throw script.oneThrows
        return HASH(sent)
      },
    },
    chain: {
      now: async () => ('clock' in script ? script.clock : NOW),
      nextGiftId: async () => {
        if (script.nextIdThrows === true) throw new Error('down')
        return 40n
      },
      mined: async (hash) => {
        const what = script.minedAt?.[Number(BigInt(hash))]
        if (what === 'reverted') return { status: 'reverted', blockNumber: 9n }
        if (what === 'unknown') return { status: 'unknown' }
        return { status: 'success', logs: [], blockNumber: 9n }
      },
      giftIdFromLogs: () => 41n,
      readBack: async (firstId, hint) => {
        log.push(`readBack:${firstId}:${hint}`)
        return script.readBack === false ? undefined : { giftId: hint ?? 41n, gift: GIFT }
      },
      stockBalance: async () => ('held' in script ? script.held : 10n ** 12n),
      revertName: async (call) => {
        log.push(`why:${nameOf(call)}`)
        return 'EnforcedPause'
      },
    },
    store: {
      keep: (making) => {
        log.push(`keep:${making.stage}:${making.firstId}:${making.claimKey === KEY}`)
        return script.keeps ?? true
      },
      patch: (claimKey, patch) => {
        log.push(`patch:${JSON.stringify(patch)}:${claimKey === KEY}`)
        return true
      },
      finish: (making, giftId) => {
        log.push(`finish:${making.stage}:${giftId}`)
        return script.finishes ?? true
      },
    },
    ask: async (asked) => {
      log.push(`ask:${asked === ask}`)
      return script.answer ?? { kind: 'bundle', bundle: fresh }
    },
  }
  const job = { ask, intent, bundle: shown, ticker: STOCK!.ticker, name: 'A stock' }
  return { ports, job, log, events, intent, ask, shown, fresh, emit: (event: SendEvent) => void events.push(event) }
}

const rows = (events: readonly SendEvent[]) => events.flatMap((event) => (event.kind === 'row' ? [`${event.row}:${event.state}`] : event.kind === 'path' ? [`path:${event.path}`] : ['repriced']))

describe('runSend with a wallet that batches', () => {
  it('saves the key, then sends all four calls as one, then reads the gift back', async () => {
    const { ports, job, log, events, emit } = await world({ batch: true })
    expect(await runSend(ports, job, emit)).toEqual({ kind: 'sent', giftId: 41n, kept: true })
    expect(log).toEqual(['keep:started:40:true', 'batch:shown0,shown1,shown2,shown3', 'readBack:40:41', 'finish:started:41'])
    expect(rows(events)).toEqual(['path:batch', 'together:in_wallet', 'together:confirming', 'together:done', 'read:working', 'read:done'])
    expect(events.some((event) => event.kind === 'row' && event.ask !== undefined)).toBe(false)
  })

  it('stops with nothing spent when the person says no, and marks the key instead of dropping it', async () => {
    const { ports, job, log, emit } = await world({ batch: true, batchThrows: { code: 4001 } })
    expect(await runSend(ports, job, emit)).toEqual({ kind: 'stopped', reason: 'wallet_refused', holding: 'nothing' })
    expect(log.at(-1)).toBe(`patch:${JSON.stringify({ stoppedAt: Number(NOW) })}:true`)
    expect(log.some((line) => line.startsWith('finish'))).toBe(false)
  })

  it('says so when the batch was undone, and when it was never seen to land', async () => {
    const undone = await world({ batch: true, batchLanding: { kind: 'failed' } })
    expect(await runSend(undone.ports, undone.job, undone.emit)).toEqual({ kind: 'stopped', reason: 'batch_failed', holding: 'nothing' })
    const unseen = await world({ batch: true, batchLanding: { kind: 'unknown' } })
    expect(await runSend(unseen.ports, unseen.job, unseen.emit)).toEqual({ kind: 'stopped', reason: 'unconfirmed', holding: 'in_flight' })
    // A batch that may yet land keeps its key unmarked, so the later look treats it as still in flight.
    expect(unseen.log.some((line) => line.startsWith('patch'))).toBe(false)
  })

  it('goes over to four calls when the wallet turns out not to batch, having sent nothing', async () => {
    const { ports, job, log, events, emit } = await world({ batch: true, batchThrows: { code: 5750 } })
    expect(await runSend(ports, job, emit)).toMatchObject({ kind: 'sent', giftId: 41n })
    expect(log.filter((line) => line.startsWith('one:'))).toEqual(['one:shown0', 'one:shown1', 'one:fresh2', 'one:fresh3'])
    expect(rows(events).filter((line) => line.startsWith('path'))).toEqual(['path:batch', 'path:plain'])
  })
})

describe('runSend with a plain wallet', () => {
  it('sends the allowance and the purchase, prices the gift again, and makes it from the fresh answer only', async () => {
    const { ports, job, log, events, emit } = await world()
    expect(await runSend(ports, job, emit)).toEqual({ kind: 'sent', giftId: 41n, kept: true })
    expect(log).toEqual([
      'keep:started:40:true',
      'one:shown0',
      'one:shown1',
      `patch:${JSON.stringify({ stage: 'bought' })}:true`,
      'ask:true',
      'one:fresh2',
      'one:fresh3',
      'readBack:40:41',
      'finish:bought:41',
    ])
    expect(rows(events)).toEqual([
      'path:plain',
      'allow_usdc:in_wallet',
      'allow_usdc:confirming',
      'allow_usdc:done',
      'buy:in_wallet',
      'buy:confirming',
      'buy:done',
      'recheck:working',
      'recheck:done',
      'repriced',
      'allow_stock:in_wallet',
      'allow_stock:confirming',
      'allow_stock:done',
      'seal:in_wallet',
      'seal:confirming',
      'seal:done',
      'read:working',
      'read:done',
    ])
  })

  it('tells the list what each approval allows when the wallet is first asked, from the call that is sent', async () => {
    const { ports, job, events, shown, fresh, emit } = await world()
    await runSend(ports, job, emit)
    const allowOf = (data: Hex): bigint => {
      const body = withoutBuilderCode(data)
      if (body === undefined) throw new Error('No Builder Code on the call.')
      const call = decodeFunctionData({ abi: erc20Abi, data: body })
      if (call.functionName !== 'approve') throw new Error('Not an approve call.')
      return call.args[1]
    }
    const asks = events.flatMap((event) => (event.kind === 'row' && event.ask !== undefined ? [[event.row, event.state, event.ask] as const] : []))
    expect(asks).toEqual([
      ['allow_usdc', 'in_wallet', allowOf(shown.calls[0].data)],
      ['allow_stock', 'in_wallet', allowOf(fresh.calls[2].data)],
    ])
    expect(allowOf(shown.calls[0].data)).toBe(USDC_IN)
    expect(allowOf(fresh.calls[2].data)).toBeGreaterThan(0n)
    const sheet = events.reduce(applyEvent, newSheet('plain'))
    expect(sheet.rows.map((entry) => [entry.id, entry.ask])).toEqual([
      ['allow_usdc', allowOf(shown.calls[0].data)],
      ['buy', null],
      ['recheck', null],
      ['allow_stock', allowOf(fresh.calls[2].data)],
      ['seal', null],
      ['read', null],
    ])
  })

  it('asks the wallet for nothing when the browser will not keep the key', async () => {
    const { ports, job, log, emit } = await world({ keeps: false, batch: true })
    expect(await runSend(ports, job, emit)).toEqual({ kind: 'stopped', reason: 'no_storage', holding: 'nothing' })
    expect(log).toEqual(['keep:started:40:true'])
  })

  it('saves nothing and asks for nothing when the chain is silent at the start', async () => {
    const noId = await world({ nextIdThrows: true })
    expect(await runSend(noId.ports, noId.job, noId.emit)).toEqual({ kind: 'stopped', reason: 'chain_silent', holding: 'nothing' })
    expect(noId.log).toEqual([])
    const noClock = await world({ clock: undefined })
    expect(await runSend(noClock.ports, noClock.job, noClock.emit)).toEqual({ kind: 'stopped', reason: 'chain_silent', holding: 'nothing' })
    expect(noClock.log).toEqual([])
  })

  it('stops before the purchase with nothing spent, and never prices again', async () => {
    const refused = await world({ oneThrowsAt: 1, oneThrows: { name: 'UserRejectedRequestError' } })
    expect(await runSend(refused.ports, refused.job, refused.emit)).toEqual({ kind: 'stopped', reason: 'wallet_refused', holding: 'nothing' })
    const broke = await world({ oneThrowsAt: 2, oneThrows: { name: 'InsufficientFundsError' } })
    expect(await runSend(broke.ports, broke.job, broke.emit)).toEqual({ kind: 'stopped', reason: 'no_fee', holding: 'nothing' })
    const undone = await world({ minedAt: { 2: 'reverted' } })
    expect(await runSend(undone.ports, undone.job, undone.emit)).toEqual({ kind: 'stopped', reason: 'purchase_failed', holding: 'nothing' })
    for (const run of [refused, broke, undone]) {
      expect(run.log.some((line) => line.startsWith('ask'))).toBe(false)
      expect(run.log.at(-1)).toBe(`patch:${JSON.stringify({ stoppedAt: Number(NOW) })}:true`)
    }
  })

  it('does not claim to know where the money is when the purchase was sent and never seen', async () => {
    const { ports, job, emit } = await world({ minedAt: { 2: 'unknown' } })
    expect(await runSend(ports, job, emit)).toEqual({ kind: 'stopped', reason: 'unconfirmed', holding: 'unsure' })
  })

  it.each<[string, Script, StopReason, string | undefined]>([
    ['the server refuses to price the gift again', { answer: { kind: 'refused', code: 'pricing_hold' } }, 'server_refused', 'pricing_hold'],
    ['the server cannot be reached', { answer: { kind: 'unreachable' } }, 'lost_touch', undefined],
    ['the chain will not say what the wallet holds', { held: undefined }, 'chain_silent', undefined],
    ['the wallet holds less stock than the fresh gift needs', { held: 7_099_999n }, 'short_stock', undefined],
  ])('keeps the stock with the sender and asks the wallet for nothing more when %s', async (_, script, reason, code) => {
    const { ports, job, log, emit } = await world(script)
    expect(await runSend(ports, job, emit)).toEqual({ kind: 'stopped', reason, holding: 'stock', ...(code === undefined ? {} : { code }) })
    expect(log.filter((line) => line.startsWith('one:'))).toEqual(['one:shown0', 'one:shown1'])
    expect(log.some((line) => line.includes('stoppedAt'))).toBe(false)
  })

  it('will not let the wallet sign a fresh answer that says something the sender did not choose', async () => {
    const { ports, job, log, intent, emit } = await world()
    const swapped = bundleFor(intent, 7_100_000n, NOW + 400n, { claimKey: privateKeyToAddress(OTHER_KEY) })
    const run = runSend({ ...ports, ask: async () => ({ kind: 'bundle', bundle: swapped }) }, job, emit)
    expect(await run).toEqual({ kind: 'stopped', reason: 'bundle_mismatch', holding: 'stock' })
    expect(log.filter((line) => line.startsWith('one:'))).toEqual(['one:shown0', 'one:shown1'])
  })

  it('keeps the key when the wallet says no to the gift itself, because that no is not always true', async () => {
    const { ports, job, log, emit } = await world({ oneThrowsAt: 4, oneThrows: { code: 4001 } })
    expect(await runSend(ports, job, emit)).toEqual({ kind: 'stopped', reason: 'wallet_refused', holding: 'stock' })
    expect(log.some((line) => line.includes('stoppedAt'))).toBe(false)
  })

  it('names the vault error when the gift itself is undone, and waits on a gift that was sent and not seen', async () => {
    const undone = await world({ minedAt: { 4: 'reverted' } })
    expect(await runSend(undone.ports, undone.job, undone.emit)).toEqual({ kind: 'stopped', reason: 'reverted', holding: 'stock', code: 'EnforcedPause' })
    expect(undone.log.at(-1)).toBe('why:fresh3')
    const unseen = await world({ minedAt: { 4: 'unknown' } })
    expect(await runSend(unseen.ports, unseen.job, unseen.emit)).toEqual({ kind: 'stopped', reason: 'unconfirmed', holding: 'in_flight' })
  })

  it('shows no link for a gift it could not read back, and keeps the key for a later look', async () => {
    const { ports, job, log, emit } = await world({ readBack: false })
    expect(await runSend(ports, job, emit)).toEqual({ kind: 'stopped', reason: 'not_read_back', holding: 'in_flight' })
    expect(log.some((line) => line.startsWith('finish'))).toBe(false)
  })

  it('says when the gift is made but the browser would not list it', async () => {
    const { ports, job, emit } = await world({ finishes: false })
    expect(await runSend(ports, job, emit)).toEqual({ kind: 'sent', giftId: 41n, kept: false })
  })
})

const making = (patch: Partial<MakingGift> = {}): MakingGift => ({
  chainId: 8453,
  sender: BUYER,
  claimKey: KEY,
  firstId: '40',
  stock: STOCK!.token,
  ticker: STOCK!.ticker,
  name: 'A stock',
  usdcIn: USDC_IN.toString(),
  people: 1,
  expiry: EXPIRY.toString(),
  note: '0x',
  madeAt: Number(NOW),
  stage: 'bought',
  stoppedAt: null,
  ...patch,
})

describe('runSend picking up a gift whose stock is already bought', () => {
  it('prices the gift again and makes it, buying nothing', async () => {
    const { ports, job, log, events, emit } = await world()
    const resumed = { ask: job.ask, intent: job.intent, ticker: job.ticker, name: job.name, resume: making() }
    expect(await runSend(ports, resumed, emit)).toEqual({ kind: 'sent', giftId: 41n, kept: true })
    expect(log).toEqual(['ask:true', 'one:fresh2', 'one:fresh3', 'readBack:40:41', 'finish:bought:41'])
    expect(rows(events)[0]).toBe('path:resume')
    expect(events.flatMap((event) => (event.kind === 'row' && event.ask !== undefined ? [event.row] : []))).toEqual(['allow_stock'])
  })

  it('refuses a wallet other than the one that bought the stock', async () => {
    const { ports, job, log, emit } = await world({ wallet: THIEF })
    const resumed = { ask: job.ask, intent: job.intent, ticker: job.ticker, name: job.name, resume: making() }
    expect(await runSend(ports, resumed, emit)).toEqual({ kind: 'stopped', reason: 'wrong_wallet', holding: 'stock' })
    expect(log).toEqual([])
  })
})

describe('the progress list', () => {
  it('keeps what an approval allows through the later states of its line', () => {
    let sheet = applyEvent(newSheet('plain'), { kind: 'row', row: 'allow_usdc', state: 'in_wallet', ask: 25_000_000n })
    sheet = applyEvent(sheet, { kind: 'row', row: 'allow_usdc', state: 'confirming', hash: HASH(3) })
    sheet = applyEvent(sheet, { kind: 'row', row: 'allow_usdc', state: 'done', hash: HASH(3) })
    expect(sheet.rows.find((entry) => entry.id === 'allow_usdc')).toEqual({ id: 'allow_usdc', state: 'done', hash: HASH(3), ask: 25_000_000n })
    expect(applyEvent(sheet, { kind: 'path', path: 'plain' }).rows.every((entry) => entry.ask === null)).toBe(true)
  })

  it('starts over when the path changes and moves one row at a time', () => {
    let sheet = newSheet('batch')
    expect(sheet.rows.map((entry) => entry.id)).toEqual(['together', 'read'])
    sheet = applyEvent(sheet, { kind: 'path', path: 'plain' })
    expect(sheet.rows.map((entry) => entry.id)).toEqual(['allow_usdc', 'buy', 'recheck', 'allow_stock', 'seal', 'read'])
    sheet = applyEvent(sheet, { kind: 'row', row: 'buy', state: 'confirming', hash: HASH(7) })
    sheet = applyEvent(sheet, { kind: 'row', row: 'buy', state: 'done' })
    expect(sheet.rows.find((entry) => entry.id === 'buy')).toEqual({ id: 'buy', state: 'done', hash: HASH(7), ask: null })
    expect(sheet.rows.filter((entry) => entry.state !== 'waiting')).toHaveLength(1)
    expect(newSheet('resume').rows.map((entry) => entry.id)).toEqual(['recheck', 'allow_stock', 'seal', 'read'])
  })
})

describe('settleMaking', () => {
  const BLOCK = 31_337n
  const io = (found: Awaited<ReturnType<RecoveryIO['find']>>, clock: bigint | 'silent' = NOW, finishes = true) => {
    const log: string[] = []
    const readAt: bigint[] = []
    const ports: RecoveryIO = {
      find: async (_, blockNumber) => {
        readAt.push(blockNumber)
        return found
      },
      now: async () => (clock === 'silent' ? undefined : { number: BLOCK, timestamp: clock }),
      finish: (_, giftId) => {
        log.push(`finish:${giftId}`)
        return finishes
      },
      drop: () => void log.push('drop'),
    }
    return { ports, log, readAt }
  }

  it('lists a gift the chain has, and lets its key go only through the list', async () => {
    const found = io({ giftId: 44n, gift: GIFT })
    expect(await settleMaking(making(), found.ports)).toEqual({ kind: 'found', giftId: 44n })
    expect(found.log).toEqual(['finish:44'])
    const full = io({ giftId: 44n, gift: GIFT }, NOW, false)
    expect((await settleMaking(making(), full.ports)).kind).toBe('unreadable')
    expect(full.log).toEqual(['finish:44'])
  })

  it('changes nothing when the chain does not answer, and reads no key without a block to read it at', async () => {
    const silent = io('unreadable')
    expect((await settleMaking(making({ stage: 'started', madeAt: 1 }), silent.ports)).kind).toBe('unreadable')
    const noClock = io('unused', 'silent')
    expect((await settleMaking(making({ stage: 'started', madeAt: 1 }), noClock.ports)).kind).toBe('unreadable')
    expect(noClock.readAt).toEqual([])
    const notABlock = io('unused')
    const odd: RecoveryIO = { ...notABlock.ports, now: async () => ({ number: 7 as unknown as bigint, timestamp: NOW + 10_000n }) }
    expect((await settleMaking(making({ stage: 'started', madeAt: 1 }), odd)).kind).toBe('unreadable')
    expect([...silent.log, ...noClock.log, ...notABlock.log]).toEqual([])
  })

  it('believes a stopped run only once the key has stayed unused for the whole wait and five minutes more', async () => {
    const stopped = making({ stage: 'started', stoppedAt: Number(NOW) })
    const early = io('unused', NOW + BigInt(STOPPED_WAIT) - 1n)
    expect(await settleMaking(stopped, early.ports)).toEqual({ kind: 'quiet' })
    const justPast = io('unused', NOW + BigInt(STOPPED_WAIT) + 1n)
    expect(await settleMaking(stopped, justPast.ports)).toEqual({ kind: 'quiet' })
    const atMargin = io('unused', NOW + BigInt(STOPPED_WAIT) + 300n)
    expect(await settleMaking(stopped, atMargin.ports)).toEqual({ kind: 'quiet' })
    expect([...early.log, ...justPast.log, ...atMargin.log]).toEqual([])
    const late = io('unused', NOW + BigInt(STOPPED_WAIT) + 301n)
    expect(await settleMaking(stopped, late.ports)).toEqual({ kind: 'gone' })
    expect(late.log).toEqual(['drop'])
    expect(late.readAt).toEqual([BLOCK])
  })

  it('never lets go of a key whose stock was bought, and says when its time has run short', async () => {
    const room = io('unused', EXPIRY - BigInt(LEAST_ROOM))
    expect(await settleMaking(making(), room.ports)).toMatchObject({ kind: 'bought', tooLate: false })
    const late = io('unused', EXPIRY - BigInt(LEAST_ROOM) + 1n)
    expect(await settleMaking(making(), late.ports)).toMatchObject({ kind: 'bought', tooLate: true })
    expect([...room.log, ...late.log]).toEqual([])
  })

  it('waits on a batch that could still land, and lets the key go five minutes after it cannot', async () => {
    const soon = io('unused', NOW + BigInt(BATCH_WINDOW) - 1n)
    expect((await settleMaking(making({ stage: 'started' }), soon.ports)).kind).toBe('in_flight')
    const justPast = io('unused', NOW + BigInt(BATCH_WINDOW) + 1n)
    expect((await settleMaking(making({ stage: 'started' }), justPast.ports)).kind).toBe('in_flight')
    expect([...soon.log, ...justPast.log]).toEqual([])
    const past = io('unused', NOW + BigInt(BATCH_WINDOW) + 301n)
    expect(await settleMaking(making({ stage: 'started' }), past.ports)).toEqual({ kind: 'gone' })
    expect(past.log).toEqual(['drop'])
    expect(past.readAt).toEqual([BLOCK])
  })
})

describe('walletFault', () => {
  it.each<[string, unknown, string]>([
    ['the standard refusal code', { code: 4001 }, 'refused'],
    ['a refusal wrapped two errors deep', { name: 'TransactionExecutionError', cause: { name: 'Wrapped', cause: { code: 4001 } } }, 'refused'],
    ['a refusal under a batch error', { code: 5760, cause: { name: 'UserRejectedRequestError' } }, 'refused'],
    ['a wallet with no batch method', { code: -32601 }, 'no_batch'],
    ['a wallet whose owner would not switch accounts', { name: 'AtomicReadyWalletRejectedUpgradeError' }, 'no_batch'],
    ['a wallet that cannot promise all or nothing', { code: 5760 }, 'no_batch'],
    ['a wallet short of the fee', { name: 'TransactionExecutionError', cause: { name: 'InsufficientFundsError' } }, 'no_fee'],
    ['anything else', new Error('socket closed'), 'failed'],
    ['something that is not an error at all', 'nope', 'failed'],
  ])('reads %s', (_, thrown, fault) => {
    expect(walletFault(thrown)).toBe(fault)
  })
})

describe('taking a gift back', () => {
  const open = { state: GiftState.Open, slots: 1, claimed: 0, expiry: EXPIRY }

  it('picks the door that fits the gift', () => {
    expect(takeBackWay(open, true, NOW)).toBe('decline')
    expect(takeBackWay(open, false, NOW)).toBeNull()
    expect(takeBackWay({ ...open, slots: 10, claimed: 3 }, false, NOW)).toBe('close')
    expect(takeBackWay(open, false, EXPIRY)).toBe('refund')
    expect(takeBackWay({ ...open, slots: 10, claimed: 3 }, true, EXPIRY + 1n)).toBe('refund')
    expect(takeBackWay({ ...open, slots: 10, claimed: 10 }, true, NOW)).toBeNull()
    for (const state of [GiftState.None, GiftState.Claimed, GiftState.Declined, GiftState.Closed, GiftState.Refunded]) {
      expect(takeBackWay({ ...open, state }, true, NOW)).toBeNull()
    }
  })

  it('reads how a gift ended from the vault state', () => {
    expect(finalOf({ state: GiftState.Open })).toBeNull()
    expect(finalOf({ state: GiftState.None })).toBeNull()
    expect(finalOf({ state: GiftState.Claimed })).toBe('claimed')
    expect(finalOf({ state: GiftState.Declined })).toBe('declined')
    expect(finalOf({ state: GiftState.Closed })).toBe('closed')
    expect(finalOf({ state: GiftState.Refunded })).toBe('refunded')
  })

  it('builds the vault calls with the Builder Code after them', () => {
    const signature: Hex = `0x${'ab'.repeat(65)}`
    const calls = [
      [closeCall(VAULT, 262n), 'close', [262n]],
      [refundCall(VAULT, 262n), 'refund', [262n]],
      [declineCall(VAULT, 261n, signature), 'decline', [261n, signature]],
    ] as const
    for (const [call, name, args] of calls) {
      expect(call.to).toBe(VAULT)
      expect(carriesBuilderCode(call.data)).toBe(true)
      const body = withoutBuilderCode(call.data)
      if (body === undefined) throw new Error('No Builder Code.')
      const read = decodeFunctionData({ abi: giftVaultAbi, data: body })
      expect(read.functionName).toBe(name)
      expect(read.args).toEqual(args)
    }
  })
})

describe('words for a gift that stopped', () => {
  const reasons: StopReason[] = [
    'no_storage',
    'chain_silent',
    'wrong_wallet',
    'wallet_refused',
    'wallet_failed',
    'no_fee',
    'batch_failed',
    'purchase_failed',
    'reverted',
    'unconfirmed',
    'server_refused',
    'lost_touch',
    'bundle_mismatch',
    'short_stock',
    'not_read_back',
  ]
  const holdings: Holding[] = ['nothing', 'stock', 'in_flight', 'unsure']

  it('says what happened for every reason, in every holding, with no raw code in it', () => {
    for (const reason of reasons) {
      for (const holding of holdings) {
        const words = stopWords({ kind: 'stopped', reason, holding, code: 'pricing_hold' }, 'NVIDIA', 'ETH')
        expect(words.happened.length).toBeGreaterThan(20)
        expect(`${words.happened} ${words.holding}`).not.toMatch(/pricing_hold|undefined|[a-z]_[a-z]/)
      }
    }
  })

  it('never says the money is untouched once the stock is bought', () => {
    for (const reason of reasons) {
      const words = stopWords({ kind: 'stopped', reason, holding: 'stock', code: 'rate_limited' }, 'NVIDIA', 'ETH')
      expect(`${words.happened} ${words.holding}`).not.toMatch(/Nothing was spent|USDC is still/)
      if (words.holding !== '') expect(words.holding).toContain('NVIDIA you bought is in your wallet')
    }
  })

  it('has its own words for the vault errors a new gift can meet, and each is a real vault error', () => {
    const real = new Set<string>(giftVaultAbi.flatMap((entry) => (entry.type === 'error' ? [entry.name] : [])))
    const met = ['ClaimKeyAlreadyUsed', 'EnforcedPause', 'TokenNotListed', 'NotAssetB20', 'ClaimWindowTooShort', 'LifetimeTooLong', 'ExpiryAfterServiceEnd', 'AmountMismatch', 'TransferFailed', 'SenderNotAllowed', 'TransfersPaused', 'VaultNotAuthorized']
    for (const name of met) {
      expect(real.has(name)).toBe(true)
      expect(knowsVaultError(name)).toBe(true)
      const words = stopWords({ kind: 'stopped', reason: 'reverted', holding: 'stock', code: name }, 'NVIDIA', 'ETH')
      expect(words.happened).not.toBe('The chain turned that step down.')
    }
    expect(stopWords({ kind: 'stopped', reason: 'reverted', holding: 'stock', code: 'SomethingNew' }, 'NVIDIA', 'ETH').happened).toBe('The chain turned that step down.')
  })

  it('names the fee coin, and labels every line of the list', () => {
    expect(stopWords({ kind: 'stopped', reason: 'no_fee', holding: 'nothing' }, 'NVIDIA', 'ETH').happened).toContain('enough ETH')
    for (const id of ['together', 'allow_usdc', 'buy', 'recheck', 'allow_stock', 'seal', 'read'] as const) expect(rowLabel(id, 'NVIDIA', '$25').length).toBeGreaterThan(8)
    expect(rowLabel('allow_usdc', 'NVIDIA', '$25')).toContain('$25')
    expect(rowStateText('confirming', 'Base')).toBe('Confirming on Base')
    expect(rowStateText('waiting', 'Base')).toBe('')
  })
})

describe('what the sent list says', () => {
  const gift = (state: number, slots: number, claimed: number) => ({ state, slots, claimed, opensAt: 0n, expiry: EXPIRY })

  it.each<[string, ReturnType<typeof gift>, bigint, string, string]>([
    ['a gift for one friend, unopened', gift(GiftState.Open, 1, 0), NOW, 'Waiting to be opened', 'waiting'],
    ['a drop some have opened', gift(GiftState.Open, 10, 3), NOW, '3 of 10 opened', 'waiting'],
    ['a drop everyone has opened but the vault still calls open', gift(GiftState.Open, 10, 10), NOW, 'All opened', 'opened'],
    ['a gift that was opened', gift(GiftState.Claimed, 1, 1), NOW, 'Opened', 'opened'],
    ['a drop that was fully opened', gift(GiftState.Claimed, 500, 500), NOW, 'All opened', 'opened'],
    ['a gift handed or taken back', gift(GiftState.Declined, 1, 0), NOW, 'Returned to you', 'back'],
    ['a drop its sender closed', gift(GiftState.Closed, 10, 4), NOW, 'Closed, 4 of 10 opened', 'back'],
    ['a gift that ran out and came back', gift(GiftState.Refunded, 1, 0), NOW, 'Ran out, returned to you', 'back'],
    ['a drop that ran out and came back', gift(GiftState.Refunded, 10, 4), NOW, 'Ran out, 4 of 10 opened', 'back'],
    ['a gift past its time and not yet returned', gift(GiftState.Open, 1, 0), EXPIRY, 'Ran out', 'over'],
    ['a drop past its time and not yet returned', gift(GiftState.Open, 10, 4), EXPIRY + 5n, 'Ran out, 4 of 10 opened', 'over'],
    ['a gift the vault has never heard of', gift(GiftState.None, 0, 0), NOW, 'Not on the chain', 'over'],
  ])('labels %s', (_, record, at, text, tone) => {
    expect(sentChip(record, at)).toEqual({ text, tone })
  })

  it('has words for each way of taking a gift back, and for each vault error a take-back can meet', () => {
    const real = new Set<string>(giftVaultAbi.flatMap((entry) => (entry.type === 'error' ? [entry.name] : [])))
    for (const way of ['decline', 'close', 'refund'] as const) {
      expect(TAKE_BACK_WORDS[way].ask.length).toBeGreaterThan(40)
      expect(TAKE_BACK_WORDS[way].yes.length).toBeGreaterThan(8)
    }
    for (const name of ['GiftNotOpen', 'NotSender', 'GiftNotExpired', 'NotADrop', 'NotPersonalGift', 'BadKeySignature']) {
      expect(real.has(name)).toBe(true)
      expect(backRevertWords(name)).not.toBe(backRevertWords(undefined))
    }
    expect(backRevertWords('SomethingNew')).toBe(backRevertWords(undefined))
    for (const inherited of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(backRevertWords(inherited), inherited).toBe(backRevertWords(undefined))
    }
    expect(backFaultWords('refused', 'ETH')).toContain('said no')
    expect(backFaultWords('no_fee', 'BNB')).toContain('enough BNB')
    expect(backFaultWords('failed', 'ETH')).toContain('Nothing changed')
  })
})
