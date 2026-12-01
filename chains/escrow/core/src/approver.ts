import { getAddress, isAddress, isAddressEqual, maxUint256, maxUint64, zeroAddress, type Address, type Hex } from 'viem'
import type { ApproverState, ChainAdapter, ChainBlock, HolderGate } from './adapter.ts'
import { vaultByAddress } from './registry.ts'
import { approvalDigest, approvalTypedData, claimDigest, moiDomain, normaliseSignature, recoverStrict } from './typedData.ts'

export type RefusalCode =
  | 'unknown_vault'
  | 'wrong_chain'
  | 'approver_stopped'
  | 'bad_recipient'
  | 'gift_not_open'
  | 'not_open_yet'
  | 'too_close_to_expiry'
  | 'already_claimed'
  | 'bad_key_signature'
  | 'gate_token_not_listed'
  | 'not_a_holder'
  | 'token_refuses'
  | 'reserve_short'
  | 'token_under_review'
  | 'approver_mismatch'
  | 'deadline_too_far'
  | 'bad_approval_signature'
  | 'store_unavailable'
  | 'upstream_error'

/** `block` is the one block every read was made at; `epoch` is the approvalEpoch() read there and signed for. */
export type ApprovalDecision =
  | Readonly<{ kind: 'approve'; deadline: bigint; epoch: bigint; approval: Hex; block: ChainBlock }>
  | Readonly<{ kind: 'refuse'; code: RefusalCode }>

export type ApproverDeps = Pick<ChainAdapter, 'chainId' | 'vault' | 'reads' | 'approverAccount' | 'tokenWatch'>

export type ApprovalRequest = Readonly<{ giftId: bigint; recipient: Address; keySignature: Hex }>

/** How long a signed approval stays good, counted from the decision block's time. */
export const APPROVAL_LIFETIME_SECONDS = 300n
/** GiftEscrow.MAX_APPROVAL_WINDOW. No approval is signed with a deadline further than this past the server's clock. */
export const MAX_APPROVAL_WINDOW_SECONDS = 600n
/** A claim this close to expiry could land after it, so it gets no approval (V3-C52). */
export const MIN_SECONDS_BEFORE_EXPIRY = 60n

const HOLDER_REFUSALS: ReadonlySet<HolderGate> = new Set(['gate_token_not_listed', 'not_a_holder', 'upstream_error'])

/**
 * Decides whether this vault's approver signs a claim of one slot of `giftId` for `recipient` on a version 3
 * vault (V3-C25), with one refusal code per check, in today's order with the vault's pause replaced by the
 * approver stop (V3-C7, V3-C80): a paused vault still pays claims, a stopped approver pays none.
 * In order: the vault is one of Moi's version 3 vaults ('unknown_vault'); the RPC reports the adapter's chain
 * ('wrong_chain'); the recipient and gift id parse; then, every read at one latest block: the approver is not
 * stopped ('approver_stopped'); the gift is open, past `opensAt` and more than 60 s before expiry; the recipient
 * is none the vault refuses ('bad_recipient'); it has not claimed; the key signature over the v3 Claim digest is
 * the gift's claim key; the holder gate; the token's rules for the vault, the recipient and the sender
 * ('token_refuses'); the reserve and the per-vault token watch; the approver in effect is this key
 * ('approver_mismatch'). It then signs Approval(giftId, recipient, deadline, epoch) for the epoch read at that
 * block, with the deadline the block's time plus 300 s, and refuses 'deadline_too_far' when that is more than 10
 * minutes past this server's own clock, so a node whose latest block runs ahead can never get a far deadline
 * signed (N17). The signature must be the strict 65-byte form and recover to the approver, or nothing leaves.
 * Chain time comes from the block; the server clock only bounds the deadline. A failed read refuses
 * 'upstream_error', and an earlier refusal wins over a later failed read. Nothing here sends anything.
 */
export async function decideApproval(deps: ApproverDeps, req: ApprovalRequest): Promise<ApprovalDecision> {
  try {
    return await decide(deps, req)
  } catch {
    return refuse('upstream_error')
  }
}

async function decide(deps: ApproverDeps, req: ApprovalRequest): Promise<ApprovalDecision> {
  const { reads, approverAccount } = deps
  const record = vaultByAddress(deps.chainId, deps.vault)
  if (record === null || record.generation !== 'v3') return refuse('unknown_vault')
  const vault = record.address

  if ((await reads.chainId()) !== deps.chainId) return refuse('wrong_chain')

  if (typeof req.recipient !== 'string' || !isAddress(req.recipient)) return refuse('bad_recipient')
  // One parsed form of the recipient feeds every read, the key signature check and the approval.
  const recipient = getAddress(req.recipient)
  const giftId = req.giftId
  if (typeof giftId !== 'bigint' || giftId < 0n || giftId > maxUint256) return refuse('gift_not_open')

  const block = await reads.latestBlock()
  if (!isUint64(block?.number) || !isUint64(block.timestamp)) return refuse('upstream_error')
  const now = block.timestamp

  // The reads that depend only on the request share one round trip. Each is unwrapped only when its check is
  // reached, so an earlier refusal still wins over a later failed read.
  const [approverRead, giftRead, refusedRead, claimedRead] = await Promise.allSettled([
    reads.approverState(vault, block.number),
    reads.readGift(vault, giftId, block.number),
    reads.refusesRecipient(vault, recipient, block.number),
    reads.hasClaimed(vault, giftId, recipient, block.number),
  ])

  const approver = unwrap(approverRead)
  if (!isApproverState(approver)) return refuse('upstream_error')
  if (approver.stopped) return refuse('approver_stopped')

  const gift = unwrap(giftRead)
  if (gift.state !== 'Open' || gift.claimed >= gift.slots) return refuse('gift_not_open')
  if (now < gift.opensAt) return refuse('not_open_yet')
  if (gift.expiry - now <= MIN_SECONDS_BEFORE_EXPIRY) return refuse('too_close_to_expiry')

  if (
    isAddressEqual(recipient, zeroAddress) ||
    isAddressEqual(recipient, vault) ||
    isAddressEqual(recipient, gift.token) ||
    unwrap(refusedRead) !== false
  ) {
    return refuse('bad_recipient')
  }
  if (unwrap(claimedRead) !== false) return refuse('already_claimed')

  const domain = moiDomain(deps.chainId, vault)
  const keySigner = await recoverStrict(claimDigest(domain, giftId, recipient), req.keySignature)
  if (keySigner === null || !isAddressEqual(keySigner, gift.claimKey)) return refuse('bad_key_signature')

  // The vault accepts any gate address that answers 32 bytes, so the chain's own list of gate tokens decides.
  const gate = await reads.holderGate(gift, recipient, block.number)
  if (gate !== 'no_gate' && gate !== 'holder') return refuse(HOLDER_REFUSALS.has(gate) ? gate : 'upstream_error')

  const rules = { token: gift.token, vault, recipient, sender: gift.sender }
  if ((await reads.tokenRulesAllow(rules, block.number)) !== true) return refuse('token_refuses')

  // The watch runs even when the reserve is short, so the shortfall also holds the token for a review.
  const [reserve, watch] = await Promise.all([
    reads.reserve(gift.token, vault, block.number),
    deps.tokenWatch.checkToken(gift.token, block),
  ])
  if (typeof reserve?.balance !== 'bigint' || typeof reserve.owed !== 'bigint') return refuse('upstream_error')
  if (reserve.balance < reserve.owed) return refuse('reserve_short')
  if (watch === 'under_review') return refuse('token_under_review')
  if (watch === 'store_unavailable') return refuse('store_unavailable')
  if (watch !== 'ok' && watch !== 'pricing_hold') return refuse('upstream_error')

  if (!isAddressEqual(approver.approver, approverAccount.address)) return refuse('approver_mismatch')

  const deadline = now + APPROVAL_LIFETIME_SECONDS
  if (deadline > serverClock() + MAX_APPROVAL_WINDOW_SECONDS || deadline > maxUint64) return refuse('deadline_too_far')

  const epoch = approver.epoch
  const signed: unknown = await approverAccount.signTypedData(approvalTypedData(domain, giftId, recipient, deadline, epoch))
  // V3-C11: the vault refuses anything but 65 bytes with v 27 or 28 and a low s, so the signer's answer is
  // checked like an input before it can leave.
  const approval = normaliseSignature(signed)
  if (approval === null) return refuse('bad_approval_signature')
  const signer = await recoverStrict(approvalDigest(domain, giftId, recipient, deadline, epoch), approval)
  if (signer === null || !isAddressEqual(signer, approverAccount.address)) return refuse('bad_approval_signature')
  return { kind: 'approve', deadline, epoch, approval, block: { number: block.number, timestamp: now } }
}

function serverClock(): bigint {
  return BigInt(Math.floor(Date.now() / 1000))
}

function isUint64(value: unknown): value is bigint {
  return typeof value === 'bigint' && value >= 0n && value <= maxUint64
}

function isApproverState(value: unknown): value is ApproverState {
  if (typeof value !== 'object' || value === null) return false
  const { approver, epoch, stopped } = value as Record<string, unknown>
  return typeof approver === 'string' && isAddress(approver) && isUint64(epoch) && typeof stopped === 'boolean'
}

function refuse(code: RefusalCode): ApprovalDecision {
  return { kind: 'refuse', code }
}

function unwrap<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason
  return result.value
}
