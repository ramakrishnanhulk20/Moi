import {
  getAddress,
  isAddress,
  isAddressEqual,
  maxUint256,
  zeroAddress,
  type Address,
  type Hex,
  type LocalAccount,
} from 'viem'
import { giftVaultAbi } from './abi/giftVault.ts'
import { tokenAllows } from './b20.ts'
import type { ChainReader } from './chain.ts'
import { claimDigest, moiDomain, moiTypes, recoverStrict } from './eip712.ts'
import { gateDecision } from './gateTokens.ts'
import type { Store } from './store.ts'
import { checkToken, readReserve } from './tokenWatch.ts'
import { GiftState, isLiveB20, readApprover, readGift, readHasClaimed } from './vault.ts'

export type RefusalCode =
  | 'wrong_chain'
  | 'vault_paused'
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
  | 'store_unavailable'
  | 'upstream_error'

/** `block` is the one block every read was made at; its timestamp is the chain time the decision used. */
export type ApprovalDecision =
  | { kind: 'approve'; deadline: bigint; approval: Hex; block: { number: bigint; timestamp: bigint } }
  | { kind: 'refuse'; code: RefusalCode }

/** The approval checks' reads plus the latest block, which supplies both the read height and the time. */
export type ApproverReader = ChainReader & {
  getBlock: (args: { blockTag: 'latest' }) => Promise<{ number: bigint; timestamp: bigint }>
}

/** `store` holds the token watch's reviewed snapshots and holds (C46); no approval is decided without it. */
export type ApproverDeps = Readonly<{
  client: ApproverReader
  vault: Address
  approverAccount: Pick<LocalAccount, 'address' | 'signTypedData'>
  store: Store
}>

export type ApprovalRequest = Readonly<{ giftId: bigint; recipient: Address; keySignature: Hex }>

/** How long a signed approval stays good. The vault refuses anything over 10 minutes past block time (C17). */
export const APPROVAL_LIFETIME_SECONDS = 300n
/** A claim this close to expiry could land after it, so it gets no approval (C19). */
export const MIN_SECONDS_BEFORE_EXPIRY = 60n

/**
 * Decides whether the approver signs a claim of one slot of `giftId` for `recipient` (C19, C21, C46). Each check
 * has its own refusal code, run in the vault's own order, and every value signed is the parsed one checked: the
 * vault is not paused ('vault_paused', the vault's own first check), the gift, the recipient, the key signature,
 * the holder gate and the token's own rules, then the gift's token: the vault holds at least what its open gifts
 * owe in it ('reserve_short'), and the token watch has not held it ('token_under_review'; 'store_unavailable'
 * when the store cannot say). A pricing hold after a multiplier change does not refuse: a claim pays raw units,
 * which no multiplier touches. Then the approver in effect.
 * Time comes only from the chain: the latest block is read once, every read is made at that block number, and
 * its timestamp drives the open, expiry and deadline checks, so this machine's clock never matters.
 * An RPC error, a timeout or any unexpected failure refuses with 'upstream_error'. Nothing here sends a
 * transaction or spends money.
 */
export async function decideApproval(deps: ApproverDeps, req: ApprovalRequest): Promise<ApprovalDecision> {
  try {
    return await decide(deps, req)
  } catch {
    return refuse('upstream_error')
  }
}

async function decide(deps: ApproverDeps, req: ApprovalRequest): Promise<ApprovalDecision> {
  const { client: latestClient, vault, approverAccount } = deps

  const expectedChainId = latestClient.chain?.id
  const chainId = await latestClient.getChainId()
  if (expectedChainId === undefined || chainId !== expectedChainId) return refuse('wrong_chain')

  if (typeof req.recipient !== 'string' || !isAddress(req.recipient)) return refuse('bad_recipient')
  // One parsed form of the recipient feeds every read, the key signature check and the approval (C41).
  const recipient = getAddress(req.recipient)
  const giftId = req.giftId
  if (typeof giftId !== 'bigint' || giftId < 0n || giftId > maxUint256) return refuse('gift_not_open')

  const block = await latestClient.getBlock({ blockTag: 'latest' })
  const now = block.timestamp
  const client = atBlock(latestClient, block.number)

  // The four reads that depend only on the request go out together, so they share one multicall. Each check
  // below unwraps its read only when it is reached, so an earlier refusal still wins over a later failed read.
  const [pausedRead, giftRead, liveB20Read, claimedRead, approverRead] = await Promise.allSettled([
    client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'paused' }),
    readGift(client, vault, giftId),
    isLiveB20(client, recipient),
    readHasClaimed(client, vault, giftId, recipient),
    readApprover(client, vault),
  ])

  // A paused vault refuses every claim, so an approval signed now could only be relayed into a revert.
  if (unwrap(pausedRead) !== false) return refuse('vault_paused')
  const gift = unwrap(giftRead)
  if (gift.state !== GiftState.Open || gift.claimed >= gift.slots) return refuse('gift_not_open')
  if (now < gift.opensAt) return refuse('not_open_yet')
  if (gift.expiry - now <= MIN_SECONDS_BEFORE_EXPIRY) return refuse('too_close_to_expiry')

  if (
    isAddressEqual(recipient, zeroAddress) ||
    isAddressEqual(recipient, vault) ||
    isAddressEqual(recipient, gift.token) ||
    unwrap(liveB20Read)
  ) {
    return refuse('bad_recipient')
  }
  if (unwrap(claimedRead)) return refuse('already_claimed')

  const domain = moiDomain(chainId, vault)
  const keySigner = await recoverStrict(claimDigest(domain, giftId, recipient), req.keySignature)
  if (keySigner === null || !isAddressEqual(keySigner, gift.claimKey)) return refuse('bad_key_signature')

  // C12: the vault cannot tell a real holder gate from any address that answers 32 bytes, so a holders-only
  // drop goes on only when its gate token is on our own list and the recipient holds enough at this block.
  const gate = await gateDecision(client, chainId, gift, recipient, block.number)
  if (gate !== 'no_gate' && gate !== 'holder') return refuse(gate)

  const [payout, origin] = await Promise.all([
    tokenAllows(client, gift.token, { sender: vault, executor: vault, receiver: recipient }),
    tokenAllows(client, gift.token, { sender: gift.sender }),
  ])
  if (!payout.ok || !origin.ok) return refuse('token_refuses')

  // C46: the watch runs even when the reserve is short, so the shortfall also holds the token for review.
  const [reserve, watch] = await Promise.all([
    readReserve(client, gift.token, vault, block.number),
    checkToken({ client, chainId, vault, store: deps.store }, gift.token, block),
  ])
  if (reserve.balance < reserve.owed) return refuse('reserve_short')
  if (watch === 'under_review') return refuse('token_under_review')
  if (watch === 'store_unavailable' || watch === 'upstream_error') return refuse(watch)

  if (!isAddressEqual(unwrap(approverRead), approverAccount.address)) return refuse('approver_mismatch')

  const deadline = now + APPROVAL_LIFETIME_SECONDS
  const approval = await approverAccount.signTypedData({
    domain,
    types: moiTypes,
    primaryType: 'Approval',
    message: { giftId, recipient, deadline },
  })
  return { kind: 'approve', deadline, approval, block: { number: block.number, timestamp: now } }
}

function refuse(code: RefusalCode): ApprovalDecision {
  return { kind: 'refuse', code }
}

// The read helpers in vault.ts and b20.ts read the latest block. Pinning them here means every answer the
// decision rests on comes from one block, the same one whose timestamp it uses.
function atBlock(client: ChainReader, blockNumber: bigint): ChainReader {
  const readContract = ((parameters: Parameters<ChainReader['readContract']>[0]) =>
    client.readContract({ ...parameters, blockNumber })) as ChainReader['readContract']
  return { chain: client.chain, getChainId: () => client.getChainId(), readContract }
}

function unwrap<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason
  return result.value
}
