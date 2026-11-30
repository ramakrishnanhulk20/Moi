import { publicNote, sealNote } from '@moi/base/note'
import { offeredForPurchase } from '@moi/bnb/escrow/value'
import { BNB_USDT, PERMIT2, type GiftTerms } from '@moi/escrow/typedData'
import type { ConnectedWallet } from '@privy-io/react-auth'
import { createWalletClient, custom, encodeFunctionData, erc20Abi, zeroAddress, type Address, type EIP1193Provider, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts'
import { bnbBuyAfford, usdtForDollars, type BnbAffordance } from './bnbAfford.ts'
import { BNB_APPROVER, checkBnbOrder, type BnbPermit2TypedData, type CheckedBnbOrder } from './bnbBuyCheck.ts'
import { bnbBuyChain, type BnbBuyChain } from './bnbBuyChain.ts'
import { bnbChallenge, bnbPrice, bnbQuote, bnbRelay, type BnbRefused, type BnbUnreachable } from './bnbBuyRequest.ts'
import { BNB_CHAIN_ID, bsc } from './bnbChain.ts'
import { bnbSigner } from './bnbSigner.ts'
import { LANDS_BEFORE_START_SECONDS, addressOf, hexBytes, payerProofLooksRight, signKeyProof, type PayerProofTypedData } from './buyCommon.ts'
import { vaultGiftLink } from './giftLink.ts'
import type { RowState } from './sendRun.ts'
import { dropMaking, finishMaking, keepMaking, storageWorks, type MakingGift } from './sentGifts.ts'
import { DROP_MAX_PEOPLE, currentVaultOn } from './vaults.ts'
import { walletFault, type WalletFault } from './walletFault.ts'

// A gift bought into BNB Chain's version 3 vault, from the moment the sender presses Send to the moment its link
// exists. The order is fixed by four rules. The claim key is saved before the wallet is asked for anything. Every
// order Moi answers passes the page check before any part of it reaches the wallet. Every purchase is paid by a
// Permit2 signature for exactly the gift's amount and sent by Moi through its private sender, so it never waits in
// the public queue where trading bots could see it and trade around it. And the gift counts as made only once the
// receipt and the vault's own record agree on it. The payment signature, the ServerOk and the buy session are never
// written anywhere: the browser's record holds only what asMaking keeps.

/**
 * The least time left on a deadline for Moi to send a signed purchase: the relayer may wait up to 15 s for its send
 * lock (bnbBuy.ts RELAYER_LOCK_WAIT_MS), and one sent later reverts on the vault and costs Moi its fee.
 */
export const RELAY_LEAST_SECONDS = 15
// A Permit2 signature is at least r and s; anything shorter is not one the relay route takes.
const LEAST_SIGNATURE_BYTES = 64
// A whole private key only giftLink reads, so the page's origin is checked by the same function that writes the link.
const PROBE_KEY: Hex = `0x${'00'.repeat(31)}01`

const BSC_USD = addressOf(BNB_USDT)
const PERMIT2_ADDRESS = addressOf(PERMIT2)

/** A typed message the run asks the wallet to sign: the payer proof, or the Permit2 payment. */
export type BnbTypedData = PayerProofTypedData | BnbPermit2TypedData

/** The sender's wallet as the run uses it. bnbBuyWallet builds it for the page; tests hand in stand-ins. */
export type BnbBuyWallet = Readonly<{
  address: Address
  /** eth_signTypedData_v4 on the run's own copy. Throws what the wallet threw. */
  signTypedData: (typedData: BnbTypedData) => Promise<Hex>
  /** Sends one call with no coin and answers its hash: only ever the exact approval to Permit2. Throws what the wallet threw. */
  sendTransaction: (tx: Readonly<{ to: Address; data: Hex }>) => Promise<Hex>
}>

export type BnbBuyServer = Readonly<{ price: typeof bnbPrice; challenge: typeof bnbChallenge; quote: typeof bnbQuote; relay: typeof bnbRelay }>

/** The browser's records, as the run uses them. Each call answers whether the browser kept the change. */
export type BnbBuyStore = Readonly<{
  works: () => boolean
  keep: (making: MakingGift) => boolean
  finish: (making: MakingGift, giftId: bigint) => boolean
  drop: (claimKey: Hex) => boolean
}>

export type BnbBuyPorts = Readonly<{
  wallet: BnbBuyWallet
  chain: BnbBuyChain
  server: BnbBuyServer
  store: BnbBuyStore
  /** The page's own origin: gift links are written for it. */
  origin: string
  newKey: () => Hex
  /** The vault approver every ServerOk must recover to. */
  approver: Address
}>

/** A gift as the sender set it: `dollars` in millionths of a dollar, BSC-USD at one dollar each. */
export type BnbBuyInput = Readonly<{
  token: Address
  ticker: string
  name: string
  dollars: bigint
  /** 1 for a gift to one person, 2 to 500 for a drop. */
  people: number
  note: string
  /** How long the gift waits to be opened, in seconds from chain time. */
  waitSeconds: number
}>

/** One line of the progress list. */
export type BnbBuyRow = 'allow_permit2' | 'prove' | 'price' | 'sign_payment' | 'relay' | 'read'

/** 'permit2': the payment is one signature, and Moi sends the purchase through its private sender. The only way a BNB purchase is paid. */
export type BnbBuyPath = 'permit2'

/** A 'path' event starts the list over with its lines; a 'row' event moves one line on. */
export type BnbBuyEvent =
  | Readonly<{ kind: 'path'; path: BnbBuyPath; rows: readonly BnbBuyRow[] }>
  | Readonly<{ kind: 'row'; row: BnbBuyRow; state: RowState; hash?: Hex }>

// batch_refused, batch_failed, unconfirmed and transaction_refused belonged to the retired wallet-sent paths and are no
// longer reached. They stay while bnbBuyWords.ts still keys its words on this list.
export type BnbBuyStopReason =
  | 'no_storage'
  | 'bad_input'
  | 'bad_note'
  | 'not_offered'
  | 'no_vault'
  | 'chain_silent'
  | 'approval_refused'
  | 'approval_failed'
  | 'challenge_mismatch'
  | 'proof_refused'
  | 'no_typed_data'
  | 'server_refused'
  | 'lost_touch'
  | 'order_mismatch'
  | 'batch_refused'
  | 'batch_failed'
  | 'unconfirmed'
  | 'signature_refused'
  | 'deadline_passed'
  | 'relay_refused'
  | 'transaction_refused'
  | 'purchase_failed'
  | 'wallet_failed'
  | 'no_fee'
  | 'not_read_back'
  | 'unexpected'

/**
 * Why a run stopped. `code` is Moi's own refusal code for 'server_refused' and 'relay_refused', and the check's rule
 * for 'order_mismatch' and 'challenge_mismatch'. `keySaved` is true when the key stays in this browser because a
 * purchase may still land: buyRecovery settles it once the chain answers.
 */
export type BnbBuyStop = Readonly<{ reason: BnbBuyStopReason; code?: string; keySaved: boolean }>

/**
 * 'short': the wallet cannot pay, and nothing was asked of it. 'stopped': no link. 'sent': the gift is made, read back
 * and on the sent list unless `kept` is false, when the link must be copied now. `received` is the stock bought and
 * `perSlot` what each person gets.
 */
export type BnbBuyOutcome =
  | Readonly<{ kind: 'short'; answer: Exclude<BnbAffordance, 'ok'> }>
  | (Readonly<{ kind: 'stopped' }> & BnbBuyStop)
  | Readonly<{ kind: 'sent'; giftId: bigint; link: string; kept: boolean; received: bigint; perSlot: bigint }>

type Stopped = Extract<BnbBuyOutcome, { kind: 'stopped' }>

const stopped = (reason: BnbBuyStopReason, keySaved: boolean, code?: string): Stopped => ({ kind: 'stopped', reason, keySaved, ...(code === undefined ? {} : { code }) })
const isStop = (value: object): value is Stopped => 'kind' in value && value.kind === 'stopped'

function inputLooksRight(input: BnbBuyInput): boolean {
  return (
    typeof input.dollars === 'bigint' &&
    input.dollars > 0n &&
    Number.isInteger(input.people) &&
    input.people >= 1 &&
    input.people <= DROP_MAX_PEOPLE &&
    Number.isSafeInteger(input.waitSeconds) &&
    input.waitSeconds > 0 &&
    typeof input.note === 'string' &&
    typeof input.ticker === 'string' &&
    typeof input.name === 'string'
  )
}

const approveData = (spender: Address, amount: bigint): Hex => encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] })

const faultReason = (fault: WalletFault, refused: BnbBuyStopReason): BnbBuyStopReason => (fault === 'refused' ? refused : fault === 'no_fee' ? 'no_fee' : 'wallet_failed')

/**
 * Makes one BNB Chain gift in the version 3 vault and answers how it ended; nothing is thrown. Every gift takes the
 * 'permit2' path, whatever the wallet could batch. In order: the browser keeps records, the vault is
 * currentVaultOn(56), the input is whole and its stock is offered for purchase (SPYB and QQQB never are); the
 * balances and the BSC-USD allowed to Permit2, on Moi's reader, against bnbBuyAfford ('permit2_approve' when the
 * allowance is short of the gift, else 'permit2', which needs no BNB: answers 'short'); then the claim key and its
 * record, saved with landsBefore at chain time + LANDS_BEFORE_START_SECONDS before any prompt. With less allowed to
 * Permit2 than the gift, an approval of exactly the gift's amount to Permit2, mined and read back, before the
 * challenge. Then the payer proof (challenge, chain time read again, payerProofLooksRight, the wallet's signature),
 * the quote, chain time read again and checkBnbOrder; the record is saved again with landsBefore at the order's
 * deadline. Then the Permit2 signature on the page's own copy and Moi's relay through its private sender. A wallet
 * that cannot sign typed data, the payer proof or the payment, stops at 'no_typed_data'. Last, readBack on Moi's
 * reader, the sent list, and the link. The key is dropped at once unless the relay POST was made; after it the key
 * stays until landsBefore. Anything that throws on the way ends the run as 'unexpected', with a saved key kept.
 */
export async function runBnbBuy(input: BnbBuyInput, ports: BnbBuyPorts, onRow: (event: BnbBuyEvent) => void): Promise<BnbBuyOutcome> {
  const saved = { key: false }
  try {
    return await buy(input, ports, onRow, saved)
  } catch {
    // Nothing here can tell how far the run got, so a saved key stays: buyRecovery lets it go once the chain says so.
    return stopped('unexpected', saved.key)
  }
}

async function buy(input: BnbBuyInput, ports: BnbBuyPorts, onRow: (event: BnbBuyEvent) => void, saved: { key: boolean }): Promise<BnbBuyOutcome> {
  const { wallet, chain, server, store } = ports
  const row = (id: BnbBuyRow, state: RowState, hash?: Hex) => onRow({ kind: 'row', row: id, state, ...(hash === undefined ? {} : { hash }) })
  const startPath = (path: BnbBuyPath, rows: readonly BnbBuyRow[]) => onRow({ kind: 'path', path, rows })

  if (!store.works()) return stopped('no_storage', false)
  const vault = currentVaultOn(BNB_CHAIN_ID)?.address
  if (vault === undefined) return stopped('no_vault', false)
  let payer: Address
  try {
    payer = addressOf(wallet.address)
    vaultGiftLink(ports.origin, BNB_CHAIN_ID, vault, 1n, PROBE_KEY)
  } catch {
    return stopped('bad_input', false)
  }
  if (payer === zeroAddress || !inputLooksRight(input)) return stopped('bad_input', false)
  if (!offeredForPurchase(input.token)) return stopped('not_offered', false)
  const token = addressOf(input.token)
  const amountIn = usdtForDollars(input.dollars)

  let now: bigint
  let usdt: bigint
  let bnb: bigint
  let allowed: bigint
  try {
    ;[now, usdt, bnb, allowed] = await Promise.all([chain.chainTime(), chain.bscUsdBalance(payer), chain.bnbBalance(payer), chain.permit2Allowance(payer)])
  } catch {
    return stopped('chain_silent', false)
  }
  const approvalFirst = allowed < amountIn
  const answer = bnbBuyAfford({ usdt, bnb }, amountIn, approvalFirst ? 'permit2_approve' : 'permit2')
  if (answer !== 'ok') return { kind: 'short', answer }

  const key = ports.newKey()
  const sealed = input.people === 1 ? await sealNote(input.note, key, { chainId: BNB_CHAIN_ID, vault }) : publicNote(input.note)
  if (!sealed.ok) return stopped('bad_note', false)
  const note = sealed.note
  const terms: GiftTerms = { token, slots: input.people, opensAt: 0n, expiry: now + BigInt(input.waitSeconds), gateToken: zeroAddress, gateMin: 0n, claimKey: privateKeyToAddress(key) }
  const keyProof = await signKeyProof(key, BNB_CHAIN_ID, vault, payer)
  let firstId: bigint
  try {
    firstId = await chain.nextGiftId(vault)
  } catch {
    return stopped('chain_silent', false)
  }
  let making: MakingGift = {
    chainId: BNB_CHAIN_ID,
    vault,
    sender: payer,
    claimKey: key,
    firstId: firstId.toString(),
    stock: token,
    ticker: input.ticker,
    name: input.name,
    usdcIn: input.dollars.toString(),
    people: input.people,
    expiry: terms.expiry.toString(),
    note,
    madeAt: Number(now),
    stage: 'started',
    stoppedAt: null,
    landsBefore: Number(now) + LANDS_BEFORE_START_SECONDS,
    batch: true,
  }
  if (!store.keep(making)) return stopped('no_storage', false)
  saved.key = true

  // Set before the first prompt or post that could pay. From then on a stop keeps the key until landsBefore: a
  // wallet's "no" is not always true, and an answer lost on the way says nothing about the chain.
  let paying = false
  const stop = (reason: BnbBuyStopReason, code?: string): Stopped => {
    if (paying) return stopped(reason, true, code)
    store.drop(key)
    return stopped(reason, false, code)
  }

  const allowPermit2 = async (): Promise<Stopped | null> => {
    row('allow_permit2', 'in_wallet')
    let hash: Hex
    try {
      hash = hexBytes(await wallet.sendTransaction({ to: BSC_USD, data: approveData(PERMIT2_ADDRESS, amountIn) }), 32)
    } catch (error) {
      row('allow_permit2', 'failed')
      return stop(faultReason(walletFault(error), 'approval_refused'))
    }
    row('allow_permit2', 'confirming', hash)
    let enough = false
    if ((await chain.mined(hash)).status === 'success') {
      try {
        enough = (await chain.permit2Allowance(payer)) >= amountIn
      } catch {
        enough = false
      }
    }
    row('allow_permit2', enough ? 'done' : 'failed', hash)
    return enough ? null : stop('approval_failed')
  }

  const proveAndQuote = async (): Promise<CheckedBnbOrder | Stopped> => {
    const path = 'permit2'
    row('prove', 'working')
    const challenge = await server.challenge({ vault, payer })
    if (challenge.kind !== 'challenge') {
      row('prove', 'failed')
      return challenge.kind === 'refused' ? stop('server_refused', challenge.code) : stop('lost_touch')
    }
    let at: bigint
    try {
      at = await chain.chainTime()
    } catch {
      row('prove', 'failed')
      return stop('chain_silent')
    }
    const proof = payerProofLooksRight(challenge.typedData, { chainId: BNB_CHAIN_ID, vault, payer, nowSeconds: at })
    if (typeof proof === 'string') {
      row('prove', 'failed')
      return stop('challenge_mismatch', proof)
    }
    row('prove', 'in_wallet')
    let signature: Hex
    try {
      signature = hexBytes(await wallet.signTypedData(proof))
    } catch (error) {
      row('prove', 'failed')
      const fault = walletFault(error)
      return stop(fault === 'no_batch' ? 'no_typed_data' : faultReason(fault, 'proof_refused'))
    }
    row('prove', 'done')
    row('price', 'working')
    const order = await server.quote({ vault, payer, terms, note, amountIn, keyProof, path, payerProof: { nonce: proof.message.nonce, signature } })
    if (order.kind !== 'order') {
      row('price', 'failed')
      return order.kind === 'refused' ? stop('server_refused', order.code) : stop('lost_touch')
    }
    try {
      at = await chain.chainTime()
    } catch {
      row('price', 'failed')
      return stop('chain_silent')
    }
    const checked = await checkBnbOrder(order, { vault, payer, terms, note, keyProof, amountIn, path, nowSeconds: at }, ports.approver)
    if (typeof checked === 'string') {
      row('price', 'failed')
      return stop('order_mismatch', checked)
    }
    making = { ...making, landsBefore: Number(checked.deadline) }
    if (!store.keep(making)) {
      row('price', 'failed')
      return stop('no_storage')
    }
    row('price', 'done')
    return checked
  }

  const readBack = async (hash: Hex, minStockOut: bigint): Promise<BnbBuyOutcome> => {
    row('read', 'working')
    const found = await chain.readBack(hash, { vault, payer, claimKey: terms.claimKey, token, slots: input.people, amountIn, minStockOut })
    if (found.kind !== 'found') {
      row('read', 'failed')
      return stop(found.kind === 'reverted' ? 'purchase_failed' : 'not_read_back')
    }
    const kept = store.finish(making, found.giftId)
    row('read', 'done')
    return { kind: 'sent', giftId: found.giftId, link: vaultGiftLink(ports.origin, BNB_CHAIN_ID, vault, found.giftId, key), kept, received: found.received, perSlot: found.perSlot }
  }

  const payPermit2 = async (payment: Extract<CheckedBnbOrder, { path: 'permit2' }>): Promise<BnbBuyOutcome> => {
    row('sign_payment', 'in_wallet')
    let permitSignature: Hex
    try {
      permitSignature = hexBytes(await wallet.signTypedData(payment.typedData))
      if ((permitSignature.length - 2) / 2 < LEAST_SIGNATURE_BYTES) throw new RangeError('Not a signature.')
    } catch (error) {
      row('sign_payment', 'failed')
      const fault = walletFault(error)
      return stop(fault === 'no_batch' ? 'no_typed_data' : faultReason(fault, 'signature_refused'))
    }
    row('sign_payment', 'done')
    try {
      if (payment.deadline - (await chain.chainTime()) < BigInt(RELAY_LEAST_SECONDS)) return stop('deadline_passed')
    } catch {
      return stop('chain_silent')
    }
    row('relay', 'working')
    paying = true
    const relayed = await server.relay({
      vault,
      terms,
      note,
      keyProof,
      buy: { payer, amountIn, minStockOut: payment.minStockOut, deadline: payment.deadline },
      routeHash: payment.routeHash,
      permitNonce: payment.nonce,
      permitSignature,
      serverOk: payment.serverOk,
    })
    if (relayed.kind !== 'sent') {
      row('relay', 'failed')
      return relayed.kind === 'refused' ? stop('relay_refused', relayed.code) : stop('lost_touch')
    }
    row('relay', 'done', relayed.hash)
    return readBack(relayed.hash, payment.minStockOut)
  }

  startPath('permit2', [...(approvalFirst ? (['allow_permit2'] as const) : []), 'prove', 'price', 'sign_payment', 'relay', 'read'])
  if (approvalFirst) {
    const refused = await allowPermit2()
    if (refused !== null) return refused
  }
  const order = await proveAndQuote()
  if (isStop(order)) return order
  return order.path === 'permit2' ? payPermit2(order) : stop('order_mismatch', 'wrong_path')
}

/** What the sender sees while typing: a gift of `dollars` (millionths of a dollar) in `token` for `people`. */
export type BnbCheckInput = Readonly<{ token: Address; dollars: bigint; people: number }>

/** The price as the page shows it before any wallet opens. `perSlotAtLeast` is the least stock each person gets. */
export type BnbChecked = Readonly<{ kind: 'priced'; block: bigint; amountIn: bigint; stockOut: bigint; minStockOut: bigint; perSlotAtLeast: bigint }>

/**
 * The automatic check: the price of this gift from /api/bnb/buy-price, with no wallet, signature or session. A stock
 * Moi does not offer for purchase (SPYB, QQQB) is never priced and answers 'price:bad_token', the server's own code for
 * it; an amount or head count that is not whole answers 'price:bad_request'. Otherwise the price route's answer.
 */
export async function bnbCheck(input: BnbCheckInput, ports: Pick<BnbBuyPorts, 'server'>, options?: Readonly<{ signal?: AbortSignal }>): Promise<BnbChecked | BnbRefused | BnbUnreachable> {
  if (!offeredForPurchase(input.token)) return { kind: 'refused', code: 'price:bad_token' }
  if (typeof input.dollars !== 'bigint' || input.dollars <= 0n || !Number.isInteger(input.people) || input.people < 1 || input.people > DROP_MAX_PEOPLE) {
    return { kind: 'refused', code: 'price:bad_request' }
  }
  const vault = currentVaultOn(BNB_CHAIN_ID)?.address
  if (vault === undefined) return { kind: 'refused', code: 'unavailable' }
  const amountIn = usdtForDollars(input.dollars)
  const price = await ports.server.price({ vault, token: addressOf(input.token), slots: input.people, amountIn }, options)
  if (price.kind !== 'price') return price
  return { kind: 'priced', block: price.block, amountIn, stockOut: price.stockOut, minStockOut: price.minStockOut, perSlotAtLeast: price.sharesPerSlotAtLeast }
}

/** The browser's own storage. */
export const bnbBuyStore: BnbBuyStore = { works: storageWorks, keep: keepMaking, finish: finishMaking, drop: dropMaking }

/** Moi's four BNB Chain purchase routes. */
export const bnbBuyServer: BnbBuyServer = { price: bnbPrice, challenge: bnbChallenge, quote: bnbQuote, relay: bnbRelay }

/**
 * The sender's wallet for a run, switched to BNB Chain first (bnbSigner). It is never asked what it can batch: every
 * purchase is a Permit2 signature that Moi sends. Throws what the wallet threw when it will not switch.
 */
export async function bnbBuyWallet(wallet: ConnectedWallet): Promise<BnbBuyWallet> {
  const signer = await bnbSigner(wallet)
  const provider = (await wallet.getEthereumProvider()) as EIP1193Provider
  const client = createWalletClient({ account: signer.address, chain: bsc, transport: custom(provider) })
  return {
    address: signer.address,
    // The BNB package carries its own copy of viem's types; the typed data is the same object at run time.
    signTypedData: (typedData) => signer.signTypedData(typedData as unknown as Parameters<typeof signer.signTypedData>[0]),
    sendTransaction: (tx) => client.sendTransaction({ account: signer.address, chain: bsc, to: tx.to, data: tx.data, value: 0n }),
  }
}

/** The live ports for a wallet, on the page at `origin`: Moi's own reader, Moi's routes, this browser's storage. */
export function bnbBuyPorts(wallet: BnbBuyWallet, origin: string): BnbBuyPorts {
  return { wallet, chain: bnbBuyChain(), server: bnbBuyServer, store: bnbBuyStore, origin, newKey: generatePrivateKey, approver: BNB_APPROVER }
}
