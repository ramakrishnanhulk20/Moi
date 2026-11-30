import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { parseAddress, vaultByAddress } from '@moi/escrow/registry'
import { giftState, type GiftState } from '@moi/escrow/state'
import { erc20Abi, isAddressEqual, isHex, maxUint256, maxUint64, parseAbi, parseEventLogs, type Abi, type Address, type Hex, type PublicClient } from 'viem'
import { bnbReader } from './bnbChain.ts'
import { readerFor } from './giftRead.ts'

// What the gift page and the Sent page read from a version 3 vault, on Base or BNB Chain. Every read goes to Moi's
// own reader for the chain, never to a wallet's node, so a wallet cannot tell the page a gift moved. A gift is read
// with its vault's own ABI, and every value that comes back is checked before the page sees it: an unknown state, a
// malformed field or a missing read is "could not check", never a gift that looks open.

/** The chains a version 3 vault is on. */
export type VaultChainId = 8453 | 56

/** A version 3 gift as getGift returns it, with its state as the vault's own name for it. */
export type VaultGift = Readonly<{
  sender: Address
  token: Address
  claimKey: Address
  gateToken: Address
  amountPerSlot: bigint
  gateMin: bigint
  opensAt: bigint
  expiry: bigint
  slots: number
  claimed: number
  state: GiftState<'v3'>
  note: Hex
}>

/** Everything a version 3 gift's page shows, all read at one block. */
export type VaultGiftSnapshot = Readonly<{
  blockNumber: bigint
  /** The chain's own clock at that block, in seconds. */
  chainNow: bigint
  gift: VaultGift
  slotsLeft: number
  /** True while Moi has stopped every claim on this vault. */
  approverStopped: boolean
  approvalEpoch: bigint
  token: Readonly<{ name: string | null; symbol: string | null; decimals: number | null }>
  /** One slot as the token counts shares, in its smallest unit, or null when that could not be read. */
  sharesPerSlot: bigint | null
}>

/**
 * 'not_a_gift': the vault is not one of Moi's version 3 vaults on that chain, or the id is outside 1 to uint256, so
 * nothing was read. 'unreachable': the chain did not answer, or answered something this page cannot trust. Neither
 * is ever shown as "no such gift".
 */
export type VaultGiftRead =
  | Readonly<{ kind: 'gift'; snapshot: VaultGiftSnapshot }>
  | Readonly<{ kind: 'not_a_gift' }>
  | Readonly<{ kind: 'unreachable' }>

/** The parts of a chain reader this file uses, so a test can hand in a reader on a stand-in node. */
export type VaultReader = Pick<PublicClient, 'getBlock' | 'multicall' | 'readContract' | 'waitForTransactionReceipt'>

/** A vault event read from a receipt. 'failed': the transaction was mined and undone at `blockNumber`. */
export type VaultConfirmation =
  | Readonly<{ kind: 'confirmed'; amount: bigint }>
  | Readonly<{ kind: 'not_seen' }>
  | Readonly<{ kind: 'failed'; blockNumber: bigint }>

/** The take-back events a sender's own transaction can end in. */
export type TakeBackEvent = 'GiftTakenBack' | 'DropClosed' | 'GiftRefunded'

const ABIS: Readonly<Record<VaultChainId, Abi>> = Object.freeze({ 8453: b20GiftVaultAbi, 56: bStockGiftVaultAbi })

// A bStock counts its shares through ERC-8056's uiMultiplier, which plain ERC-20 does not name.
const TOKEN_ABI = [...erc20Abi, ...parseAbi(['function uiMultiplier() view returns (uint256)'])] as const

const MAX_UINT32 = 2 ** 32 - 1
const ONE_SHARE = 10n ** 18n

/**
 * How long a confirmation waits for the transaction's receipt. Two minutes, the Sent page's wait for a take-back:
 * a wallet-sent transaction may not be mined yet, and a relayed one only needs Moi's reader to catch up.
 */
export const VAULT_CONFIRM_WAIT_MS = 120_000

function isVaultChain(chainId: unknown): chainId is VaultChainId {
  return chainId === 8453 || chainId === 56
}

/**
 * The vault as the registry holds it, checksummed by its one address parser, or null unless it is one of Moi's
 * version 3 vaults on `chainId`. Every read, confirmation and request for a v3 gift names its vault through this.
 */
export function v3VaultAddress(chainId: unknown, vault: unknown): Address | null {
  if (!isVaultChain(chainId)) return null
  const record = vaultByAddress(chainId, vault)
  return record !== null && record.generation === 'v3' ? record.address : null
}

/** True for a gift id a vault can hold: a bigint from 1 to uint256. */
export function giftIdInRange(giftId: unknown): giftId is bigint {
  return typeof giftId === 'bigint' && giftId >= 1n && giftId <= maxUint256
}

function moiReader(chainId: VaultChainId): VaultReader {
  if (chainId === 56) return bnbReader()
  const reader = readerFor(chainId)
  if (reader === undefined) throw new Error('The page has no reader for Base.')
  return reader
}

/**
 * Shares in one slot of a bStock gift: amountPerSlot x uiMultiplier / 1e18, rounded down, in the token's smallest
 * unit, where the multiplier is ERC-8056 fixed point with 18 decimals (1e18 is one token per share). Integer math
 * only. The one place the page works out BNB shares (ruling O). Throws RangeError for a value that is not a whole
 * number of zero or more.
 */
export function bStockShares(amountPerSlot: bigint, uiMultiplier: bigint): bigint {
  if (typeof amountPerSlot !== 'bigint' || amountPerSlot < 0n) throw new RangeError('The amount must be a whole number of zero or more.')
  if (typeof uiMultiplier !== 'bigint' || uiMultiplier < 0n) throw new RangeError('The multiplier must be a whole number of zero or more.')
  return (amountPerSlot * uiMultiplier) / ONE_SHARE
}

function uintOf(value: unknown, max: bigint): bigint | null {
  return typeof value === 'bigint' && value >= 0n && value <= max ? value : null
}

function smallUintOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_UINT32 ? value : null
}

// getGift's tuple, field by field. Null for anything a version 3 vault could not have returned.
function giftOf(raw: unknown): VaultGift | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  const sender = parseAddress(r.sender)
  const token = parseAddress(r.token)
  const claimKey = parseAddress(r.claimKey)
  const gateToken = parseAddress(r.gateToken)
  const amountPerSlot = uintOf(r.amountPerSlot, maxUint256)
  const gateMin = uintOf(r.gateMin, maxUint256)
  const opensAt = uintOf(r.opensAt, maxUint64)
  const expiry = uintOf(r.expiry, maxUint64)
  const slots = smallUintOf(r.slots)
  const claimed = smallUintOf(r.claimed)
  const note = typeof r.note === 'string' && isHex(r.note, { strict: true }) ? (r.note as Hex) : null
  if (sender === null || token === null || claimKey === null || gateToken === null || note === null) return null
  if (amountPerSlot === null || gateMin === null || opensAt === null || expiry === null || slots === null || claimed === null) return null
  let state: GiftState<'v3'>
  try {
    state = giftState('v3', typeof r.state === 'number' ? r.state : Number.NaN)
  } catch {
    return null
  }
  return Object.freeze({ sender, token, claimKey, gateToken, amountPerSlot, gateMin, opensAt, expiry, slots, claimed, state, note })
}

/**
 * Reads gift `giftId` of version 3 vault `vault` on `chainId`, with the vault, the approver's standing and the token
 * all read at one block, the latest, on Moi's own reader for the chain (`reader` is for tests). A gift the vault
 * never made comes back with state 'None', no token and no shares; the approver's standing is read either way.
 * Shares per slot are giftSharesPerSlot on Base and bStockShares(amountPerSlot, uiMultiplier) on BNB Chain, null
 * when the read failed. Token name, symbol and decimals are null when the token would not say. Never throws.
 */
export async function readVaultGift(chainId: VaultChainId, vault: string, giftId: bigint, reader?: VaultReader): Promise<VaultGiftRead> {
  const address = v3VaultAddress(chainId, vault)
  if (address === null || !giftIdInRange(giftId)) return { kind: 'not_a_gift' }
  const abi = ABIS[chainId]
  try {
    const client = reader ?? moiReader(chainId)
    const block = await client.getBlock({ blockTag: 'latest' })
    const blockNumber = uintOf(block.number, maxUint64)
    const chainNow = uintOf(block.timestamp, maxUint64)
    if (blockNumber === null || chainNow === null) return { kind: 'unreachable' }
    const about = { address, abi, args: [giftId] } as const
    const [giftReply, slotsReply, stoppedReply, epochReply] = await client.multicall({
      blockNumber,
      allowFailure: true,
      contracts: [
        { ...about, functionName: 'getGift' },
        { ...about, functionName: 'slotsLeft' },
        { address, abi, functionName: 'approverStopped' },
        { address, abi, functionName: 'approvalEpoch' },
      ],
    })
    if (giftReply?.status !== 'success' || slotsReply?.status !== 'success' || stoppedReply?.status !== 'success' || epochReply?.status !== 'success') {
      return { kind: 'unreachable' }
    }
    const gift = giftOf(giftReply.result)
    const slotsLeft = smallUintOf(slotsReply.result)
    const approvalEpoch = uintOf(epochReply.result, maxUint64)
    const approverStopped = stoppedReply.result
    if (gift === null || slotsLeft === null || approvalEpoch === null || typeof approverStopped !== 'boolean') return { kind: 'unreachable' }
    const atBlock = { blockNumber, chainNow, gift, slotsLeft, approverStopped, approvalEpoch }
    if (gift.state === 'None') {
      return { kind: 'gift', snapshot: { ...atBlock, token: { name: null, symbol: null, decimals: null }, sharesPerSlot: null } }
    }

    const token = { address: gift.token, abi: TOKEN_ABI } as const
    const shareRead =
      chainId === 8453 ? ({ ...about, functionName: 'giftSharesPerSlot' } as const) : ({ ...token, functionName: 'uiMultiplier' } as const)
    const [name, symbol, decimals, shares] = await client.multicall({
      blockNumber,
      allowFailure: true,
      contracts: [{ ...token, functionName: 'name' }, { ...token, functionName: 'symbol' }, { ...token, functionName: 'decimals' }, shareRead],
    })
    const shareValue = shares?.status === 'success' ? uintOf(shares.result, maxUint256) : null
    const sharesPerSlot = shareValue === null ? null : chainId === 8453 ? shareValue : bStockShares(gift.amountPerSlot, shareValue)
    const decimalsValue = decimals?.status === 'success' ? decimals.result : null
    return {
      kind: 'gift',
      snapshot: {
        ...atBlock,
        token: {
          name: name?.status === 'success' && typeof name.result === 'string' ? name.result : null,
          symbol: symbol?.status === 'success' && typeof symbol.result === 'string' ? symbol.result : null,
          decimals: typeof decimalsValue === 'number' && Number.isInteger(decimalsValue) && decimalsValue >= 0 && decimalsValue <= 255 ? decimalsValue : null,
        },
        sharesPerSlot,
      },
    }
  } catch {
    return { kind: 'unreachable' }
  }
}

/**
 * Whether `wallet` has already been paid a slot of gift `giftId`, from the vault's own hasClaimed at the latest
 * block on Moi's reader. Undefined when that cannot be told: the chain did not answer, or the vault, the gift id or
 * the wallet is not one this page reads. Never throws.
 */
export async function hasClaimed(chainId: VaultChainId, vault: string, giftId: bigint, wallet: string, reader?: VaultReader): Promise<boolean | undefined> {
  const address = v3VaultAddress(chainId, vault)
  const who = parseAddress(wallet)
  if (address === null || who === null || !giftIdInRange(giftId)) return undefined
  try {
    const client = reader ?? moiReader(chainId)
    const result: unknown = await client.readContract({ address, abi: ABIS[chainId], functionName: 'hasClaimed', args: [giftId, who] })
    return typeof result === 'boolean' ? result : undefined
  } catch {
    return undefined
  }
}

type VaultEvent = 'GiftClaimed' | 'GiftDeclined' | TakeBackEvent

// The vault's own `eventName` for this gift and this person in the mined transaction `txHash`, read from Moi's
// reader. Only logs the vault itself wrote are decoded, so a token or another contract emitting a look-alike event
// in the same transaction can never count.
async function confirmEvent(
  chainId: VaultChainId,
  vault: string,
  txHash: string,
  eventName: VaultEvent,
  expect: Readonly<{ giftId: bigint; party: 'recipient' | 'sender'; address: string }>,
  reader: VaultReader | undefined,
): Promise<VaultConfirmation> {
  const address = v3VaultAddress(chainId, vault)
  const party = parseAddress(expect.address)
  if (address === null || party === null || !giftIdInRange(expect.giftId)) return { kind: 'not_seen' }
  if (typeof txHash !== 'string' || !isHex(txHash, { strict: true }) || txHash.length !== 66) return { kind: 'not_seen' }
  try {
    const client = reader ?? moiReader(chainId)
    const receipt = await client.waitForTransactionReceipt({ hash: txHash as Hex, timeout: VAULT_CONFIRM_WAIT_MS, pollingInterval: 1_500 })
    if (receipt.status !== 'success') return { kind: 'failed', blockNumber: receipt.blockNumber }
    const own = receipt.logs.filter((log) => isAddressEqual(log.address, address))
    for (const log of parseEventLogs({ abi: ABIS[chainId], eventName, logs: own })) {
      if (!isAddressEqual(log.address, address)) continue
      const args = log.args as Record<string, unknown>
      const who = parseAddress(args[expect.party])
      const amount = uintOf(args.amount, maxUint256)
      if (args.giftId === expect.giftId && who !== null && who === party && amount !== null) return { kind: 'confirmed', amount }
    }
    return { kind: 'not_seen' }
  } catch {
    return { kind: 'not_seen' }
  }
}

/**
 * Whether claim transaction `txHash` paid gift `giftId` to `recipient`: 'confirmed' with the amount only on the
 * vault's own GiftClaimed for exactly that gift and wallet, in a receipt from Moi's reader. 'failed' when the
 * transaction was undone; 'not_seen' for anything else, a wait of VAULT_CONFIRM_WAIT_MS with no receipt included.
 * "It's yours" is said on 'confirmed' and nothing weaker. Never throws.
 */
export function confirmVaultClaim(
  chainId: VaultChainId,
  vault: string,
  txHash: string,
  expect: Readonly<{ giftId: bigint; recipient: string }>,
  reader?: VaultReader,
): Promise<VaultConfirmation> {
  return confirmEvent(chainId, vault, txHash, 'GiftClaimed', { giftId: expect.giftId, party: 'recipient', address: expect.recipient }, reader)
}

/** As confirmVaultClaim, for a hand-back: the vault's own GiftDeclined for gift `giftId` going back to `sender`. */
export function confirmVaultDecline(
  chainId: VaultChainId,
  vault: string,
  txHash: string,
  expect: Readonly<{ giftId: bigint; sender: string }>,
  reader?: VaultReader,
): Promise<VaultConfirmation> {
  return confirmEvent(chainId, vault, txHash, 'GiftDeclined', { giftId: expect.giftId, party: 'sender', address: expect.sender }, reader)
}

/**
 * As confirmVaultClaim, for a sender's own take-back: the vault's own `event` (GiftTakenBack from takeBack,
 * DropClosed from close, GiftRefunded from refund) for gift `giftId` going back to `sender`. Only the event the
 * call that was sent ends in counts.
 */
export function confirmVaultTakeBack(
  chainId: VaultChainId,
  vault: string,
  txHash: string,
  expect: Readonly<{ giftId: bigint; sender: string; event: TakeBackEvent }>,
  reader?: VaultReader,
): Promise<VaultConfirmation> {
  if (expect.event !== 'GiftTakenBack' && expect.event !== 'DropClosed' && expect.event !== 'GiftRefunded') return Promise.resolve({ kind: 'not_seen' })
  return confirmEvent(chainId, vault, txHash, expect.event, { giftId: expect.giftId, party: 'sender', address: expect.sender }, reader)
}
