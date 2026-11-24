import { DECLARATION_V1_HASH } from '@moi/base/declaration'
import { moiDomain, moiTypes } from '@moi/base/eip712'
import { zeroAddress, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

// What the send page asks Moi's server, and how it reads the answer. The server prices the gift, checks it and
// hands back the calls for the sender's own wallet to sign. Moi never holds the sender's money.

const SEND_ROUTES: Readonly<Record<number, string>> = { 8453: '/api/base/send' }

const CODE = /^[a-z]+(?:_[a-z]+)*(?::[a-z]+(?:_[a-z]+)*)?$/
const DIGITS = /^(0|[1-9][0-9]{0,77})$/
const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const DATA = /^0x(?:[0-9a-fA-F]{2})*$/

/** One call for the sender's wallet, exactly as the server built it. */
export type GiftCall = Readonly<{ to: Address; data: Hex; gas: bigint }>

/** The server's priced, checked gift: what the money buys and the four calls that make it. */
export type GiftBundle = Readonly<{
  /** The chain time, in seconds, by which the purchase must land. After it the purchase undoes itself. */
  deadline: bigint
  amountOut: bigint
  minOut: bigint
  amountPerSlot: bigint
  slots: number
  total: bigint
  calls: readonly [GiftCall, GiftCall, GiftCall, GiftCall]
}>

export type SendAnswer = Readonly<{ kind: 'bundle'; bundle: GiftBundle }> | Readonly<{ kind: 'refused'; code: string }> | Readonly<{ kind: 'unreachable' }>

/** What a sender has chosen, ready to be asked about. Times are Unix seconds on the chain's own clock. */
export type GiftAsk = Readonly<{
  chainId: number
  stock: Address
  usdcIn: bigint
  buyer: Address
  people: number
  claimKey: Hex
  vault: Address | null
  expiry: bigint
  note: Hex
}>

/** The claim key's signature over `KeyProof(buyer)`: proof to the vault that whoever funds the gift holds its key. */
export function signKeyProof(claimKey: Hex, chainId: number, vault: Address, buyer: Address): Promise<Hex> {
  return privateKeyToAccount(claimKey).signTypedData({
    domain: moiDomain(chainId, vault),
    types: moiTypes,
    primaryType: 'KeyProof',
    message: { sender: buyer },
  })
}

/**
 * The body of a send request. While a chain has no vault yet there is nothing real for the key to sign over, so
 * the proof is signed over the zero address: the server runs every other check and then says the vault is not
 * there, which is the honest answer.
 */
export async function sendBody(ask: GiftAsk): Promise<Record<string, unknown>> {
  return {
    chainId: ask.chainId,
    stock: ask.stock,
    usdcIn: ask.usdcIn.toString(),
    buyer: ask.buyer,
    slots: ask.people,
    claimKey: privateKeyToAccount(ask.claimKey).address,
    keyProof: await signKeyProof(ask.claimKey, ask.chainId, ask.vault ?? zeroAddress, ask.buyer),
    opensAt: '0',
    expiry: ask.expiry.toString(),
    gateToken: zeroAddress,
    gateMin: '0',
    sealedNote: ask.note,
    declarationHash: DECLARATION_V1_HASH,
  }
}

function readCall(value: unknown): GiftCall | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { to, data, gas } = value as { to?: unknown; data?: unknown; gas?: unknown }
  if (typeof to !== 'string' || !ADDRESS.test(to)) return undefined
  if (typeof data !== 'string' || !DATA.test(data)) return undefined
  if (typeof gas !== 'string' || !DIGITS.test(gas)) return undefined
  return { to: to as Address, data: data as Hex, gas: BigInt(gas) }
}

/**
 * Reads the send route's reply. A bundle must be whole and well formed, four calls and every amount a plain
 * number, or the reply is 'unreachable': a sender is never shown figures the page could not read exactly.
 */
export function readSendAnswer(reply: unknown): SendAnswer {
  if (typeof reply !== 'object' || reply === null) return { kind: 'unreachable' }
  const answer = reply as Record<string, unknown>
  if (answer.kind === 'refused' || answer.kind === 'refuse') {
    return typeof answer.code === 'string' && answer.code.length <= 80 && CODE.test(answer.code) ? { kind: 'refused', code: answer.code } : { kind: 'unreachable' }
  }
  if (answer.kind !== 'bundle' || !Array.isArray(answer.calls) || answer.calls.length !== 4) return { kind: 'unreachable' }
  const calls = (answer.calls as unknown[]).map(readCall)
  const amounts = [answer.amountOut, answer.minOut, answer.amountPerSlot, answer.total, answer.deadline]
  if (calls.some((call) => call === undefined) || amounts.some((amount) => typeof amount !== 'string' || !DIGITS.test(amount))) return { kind: 'unreachable' }
  if (typeof answer.slots !== 'number' || !Number.isInteger(answer.slots) || answer.slots < 1) return { kind: 'unreachable' }
  const [amountOut, minOut, amountPerSlot, total, deadline] = (amounts as string[]).map((amount) => BigInt(amount)) as [bigint, bigint, bigint, bigint, bigint]
  return {
    kind: 'bundle',
    bundle: { deadline, amountOut, minOut, amountPerSlot, slots: answer.slots, total, calls: calls as unknown as GiftBundle['calls'] },
  }
}

/** Asks the server to price and check a gift. 'unreachable' covers a lost connection and a reply it could not read. */
export async function requestGift(ask: GiftAsk): Promise<SendAnswer> {
  const route = SEND_ROUTES[ask.chainId]
  if (route === undefined) return { kind: 'refused', code: 'bad_request' }
  try {
    const response = await fetch(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(await sendBody(ask)),
      cache: 'no-store',
    })
    return readSendAnswer(await response.json())
  } catch {
    return { kind: 'unreachable' }
  }
}
