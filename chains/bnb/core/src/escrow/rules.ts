import {
  BaseError,
  encodeFunctionData,
  ExecutionRevertedError,
  getAddress,
  HttpRequestError,
  hexToBytes,
  isAddressEqual,
  keccak256,
  parseAbi,
  TimeoutError,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { loadBnbEscrowRecord } from '@moi/escrow/records'
import { parseAddress } from '@moi/escrow/registry'
import { BNB_USDT, PERMIT2 } from '@moi/escrow/typedData'
import { EXPECTED_ROUTER } from '../checks.ts'
import { escrowVault } from './vault.ts'

// BStockGiftVault's token rules and recipient refusals, read from the server the way the vault reads them on chain
// (BStockGiftVault.sol _ruleContract, _compliant, _paused, _refusedRecipient), so a claim the approver signs is one
// the vault and the token will pay. Each rule read is an eth_call from the vault's own address, so the rule
// contract sees the same caller, with exactly the vault's RULE_READ_GAS for the call itself. A revert is the
// chain's own "no", which the vault's static call also sees as failure; any other failure (a dead node, a timeout,
// an HTTP error, a call that ran out of gas) is no answer at all and throws, so a read failure never becomes a yes
// or a "not refused".

/** BStockGiftVault.RULE_READ_GAS: the gas each rule read gets, and the most a heavier rule set may use. */
export const RULE_READ_GAS = 100_000n

/** The three addresses BStockGiftVault refuses as recipients by name: BSC-USD, Binance's trading contract, Permit2. */
export const REFUSED_BY_NAME: readonly Address[] = Object.freeze([BNB_USDT, EXPECTED_ROUTER, PERMIT2].map((a) => getAddress(a)))

const bStockAbi = parseAbi(['function compliance() view returns (address)', 'function pauseManager() view returns (address)'])
const complianceAbi = parseAbi(['function checkIsCompliant(address token, address user) view'])
const pauseAbi = parseAbi(['function isTokenPaused(address token) view returns (bool)'])

export type RuleGetter = 'compliance' | 'pauseManager'

const ADDRESS_LIMIT = 1n << 160n

/** The client with every readContract pinned to `blockNumber`, the way vault.ts's reader expects a pinned client. */
export function atBlock(client: PublicClient, blockNumber: bigint): PublicClient {
  const readContract = ((parameters: Parameters<PublicClient['readContract']>[0]) =>
    client.readContract({ ...parameters, blockNumber } as Parameters<PublicClient['readContract']>[0])) as PublicClient['readContract']
  return { ...client, readContract }
}

function requireAddress(value: unknown, what: string): Address {
  const parsed = parseAddress(value)
  if (parsed === null) throw new TypeError(`The ${what} is not an address, or its checksum is wrong.`)
  return parsed
}

// EIP-2028 call data cost on top of the 21,000 base, so the call frame itself is left exactly RULE_READ_GAS.
function callGas(data: Hex): bigint {
  let cost = 21_000n
  for (const byte of hexToBytes(data)) cost += byte === 0 ? 4n : 16n
  return RULE_READ_GAS + cost
}

/** Whether `error` is a node's revert of the call, and not a transport failure that happens to mention one. */
export function isRevert(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false
  if (error.walk((e) => e instanceof HttpRequestError || e instanceof TimeoutError) !== null) return false
  return error.walk((e) => e instanceof ExecutionRevertedError) !== null
}

type Answer = Readonly<{ ok: true; data: Hex }> | Readonly<{ ok: false }>

/** One rule read as the vault makes it: from the vault, to `to`, under RULE_READ_GAS, at `blockNumber`. */
async function ruleCall(client: PublicClient, vault: Address, to: Address, data: Hex, blockNumber: bigint): Promise<Answer> {
  try {
    const result = await client.call({ account: vault, to, data, gas: callGas(data), blockNumber })
    return { ok: true, data: result.data ?? '0x' }
  } catch (error) {
    if (isRevert(error)) return { ok: false }
    throw error
  }
}

// GiftEscrow._readWord: ok only when the call succeeded and returned exactly 32 bytes.
function word(answer: Answer): bigint | null {
  if (!answer.ok || !/^0x[0-9a-fA-F]{64}$/.test(answer.data)) return null
  return BigInt(answer.data)
}

/**
 * The contract `token`'s `getter` names, as the vault's _ruleContract reads it before its code check: the address
 * in a 32-byte answer that is non-zero with clean upper bits, else null (a revert, a short or long answer, zero).
 */
export async function namedByGetter(client: PublicClient, vault: Address, token: Address, getter: RuleGetter, blockNumber: bigint): Promise<Address | null> {
  const answer = await ruleCall(client, vault, token, encodeFunctionData({ abi: bStockAbi, functionName: getter }), blockNumber)
  const value = word(answer)
  if (value === null || value === 0n || value >= ADDRESS_LIMIT) return null
  return getAddress(`0x${value.toString(16).padStart(40, '0')}`)
}

/** Whether `account` has code at `blockNumber`. An EIP-7702 delegation counts, as EXTCODESIZE counts it. */
export async function hasCode(client: PublicClient, account: Address, blockNumber: bigint): Promise<boolean> {
  const code = await client.getCode({ address: account, blockNumber })
  return code !== undefined && code !== '0x'
}

/** The vault's _ruleContract: what namedByGetter answers, but only when that address has code; else null. */
export async function ruleContract(client: PublicClient, vault: Address, token: Address, getter: RuleGetter, blockNumber: bigint): Promise<Address | null> {
  const named = await namedByGetter(client, vault, token, getter, blockNumber)
  return named !== null && (await hasCode(client, named, blockNumber)) ? named : null
}

/** The vault's _compliant under the compliance contract `rules`: false for none, true only when the check returns. */
export async function compliantUnder(
  client: PublicClient,
  vault: Address,
  rules: Address | null,
  token: Address,
  account: Address,
  blockNumber: bigint,
): Promise<boolean> {
  if (rules === null) return false
  const data = encodeFunctionData({ abi: complianceAbi, functionName: 'checkIsCompliant', args: [token, account] })
  return (await ruleCall(client, vault, rules, data, blockNumber)).ok
}

/** The vault's _paused under the pause contract `pauseRules`: paused unless it answers exactly the word for false. */
export async function pausedUnder(client: PublicClient, vault: Address, pauseRules: Address | null, token: Address, blockNumber: bigint): Promise<boolean> {
  if (pauseRules === null) return true
  const data = encodeFunctionData({ abi: pauseAbi, functionName: 'isTokenPaused', args: [token] })
  return word(await ruleCall(client, vault, pauseRules, data, blockNumber)) !== 0n
}

/**
 * Whether `token`'s own rules, read live at `blockNumber`, let the vault pay `recipient` and still allow the gift's
 * original `sender` (V3-C48): the compliance contract the token names (with code) passes the vault, the recipient
 * and the sender, and the pause contract it names (with code) says the token is not paused. One compliance check
 * covers an account both sending and receiving, so the sender is asked once. The getters are read on every call;
 * no rule contract is remembered. The code checks run beside the rule reads, since a call to an address without
 * code succeeds and only the pair decides. Throws on a failed read.
 */
export async function tokenRulesAllow(
  client: PublicClient,
  vault: Address,
  q: Readonly<{ token: string; recipient: string; sender: string }>,
  blockNumber: bigint,
): Promise<boolean> {
  const token = requireAddress(q.token, 'token')
  const recipient = requireAddress(q.recipient, 'recipient')
  const sender = requireAddress(q.sender, 'sender')
  const [compliance, pause] = await Promise.all([
    namedByGetter(client, vault, token, 'compliance', blockNumber),
    namedByGetter(client, vault, token, 'pauseManager', blockNumber),
  ])
  if (compliance === null || pause === null) return false
  const answers = await Promise.all([
    hasCode(client, compliance, blockNumber),
    hasCode(client, pause, blockNumber),
    compliantUnder(client, vault, compliance, token, vault, blockNumber),
    compliantUnder(client, vault, compliance, token, recipient, blockNumber),
    compliantUnder(client, vault, compliance, token, sender, blockNumber),
    pausedUnder(client, vault, pause, token, blockNumber).then((paused) => !paused),
  ])
  return answers.every((yes) => yes)
}

/**
 * Whether the vault would refuse `recipient` beyond zero, itself and the gift's own token, which the approver
 * checks itself: BSC-USD, the trading contract and Permit2 by name; then, only for an address with code, a bStock
 * by the vault's own stock test (the pinned code hash and a compliance contract with code), or a compliance or
 * pause contract that a listed token, or a token open gifts are owed, names at this block. A plain wallet costs one
 * code read. The vault has no getter for every token it ever held, so "owed" is checked over the nine tokens its
 * deploy record lists and whatever it lists now. Not covered: a token listed after deployment and since delisted
 * while gifts still owe it, and anything else the vault does not refuse either; the server's own-wallet rule
 * (V3-C71) is the real guard. Throws on a failed read.
 */
export async function refusesRecipient(client: PublicClient, vault: Address, recipient: string, blockNumber: bigint): Promise<boolean> {
  const account = requireAddress(recipient, 'recipient')
  if (REFUSED_BY_NAME.some((named) => isAddressEqual(named, account))) return true
  const code = await client.getCode({ address: account, blockNumber })
  if (code === undefined || code === '0x') return false

  const reader = escrowVault(atBlock(client, blockNumber), vault)
  const [stockCodehash, listed] = await Promise.all([reader.stockCodehash(), reader.listedTokens()])
  const unlisted = recordTokens().filter((token) => !listed.some((l) => isAddressEqual(l, token)))
  const owed = await Promise.all(unlisted.map(async (token) => ((await reader.liabilities(token)) > 0n ? token : null)))
  const watched = [...listed, ...owed.filter((token): token is Address => token !== null)]

  const isStock = async () =>
    keccak256(code) === stockCodehash.toLowerCase() && (await ruleContract(client, vault, account, 'compliance', blockNumber)) !== null
  // `account` has code, so a getter naming it is _ruleContract naming it; no second code read is needed.
  const namesAccount = async (token: Address) => {
    const [compliance, pause] = await Promise.all([
      namedByGetter(client, vault, token, 'compliance', blockNumber),
      namedByGetter(client, vault, token, 'pauseManager', blockNumber),
    ])
    return compliance === account || pause === account
  }
  const answers = await Promise.all([isStock(), ...watched.map(namesAccount)])
  return answers.some((yes) => yes)
}

let recorded: readonly Address[] | undefined
function recordTokens(): readonly Address[] {
  recorded ??= Object.freeze(loadBnbEscrowRecord().tokens.map((token) => requireAddress(token, 'recorded token')))
  return recorded
}
