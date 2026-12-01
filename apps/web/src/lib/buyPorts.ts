import { loadBaseEscrowRecord } from '@moi/escrow/records'
import type { ConnectedWallet } from '@privy-io/react-auth'
import type { Address, Hex, TypedDataDefinition } from 'viem'
import { baseBuyChain, type Mined, type ReadBack, type ReadBackExpect } from './buyChain.ts'
import type { PayerProofTypedData } from './buyCommon.ts'
import type { ReceiveTypedData } from './buyCheck.ts'
import { baseChallenge, basePrice, baseQuote, baseRelay } from './buyRequest.ts'
import { chainTime } from './giftRead.ts'
import type { BatchLanding } from './sendRun.ts'
import { dropMaking, finishMaking, keepMaking, type MakingGift } from './sentGifts.ts'
import { currentVaultOn } from './vaults.ts'
import { openWallet, type PortCall, type WalletPort } from './walletPort.ts'

// Everything a Base purchase into the version 3 vault touches, as one object: the payer's wallet, Moi's own reader
// for Base, Moi's server, this browser's list of gifts in the making, and where the paymaster answers. buyRun.ts
// reaches the world only through these, so a test can drive every turn of a send with stand-ins.

/** One call of a batch, exactly as the page checked it. The wallet sets the batch's own gas. */
export type BuyCall = Readonly<{ to: Address; data: Hex }>

export type BuyWalletPort = Readonly<{
  address: Address
  /** True when the wallet says it can send several calls as one all-or-nothing batch on Base. Never asks its owner. */
  canBatch: () => Promise<boolean>
  /**
   * Sends the calls as one atomic batch, calls `accepted` once the wallet has taken it, then waits for it to land.
   * With `paymasterUrl`, Moi's paymaster is asked to pay the fee. Throws what the wallet threw.
   */
  sendBatch: (calls: readonly BuyCall[], accepted: () => void, paymasterUrl: string | undefined) => Promise<BatchLanding>
  /** Sends one transaction and answers its hash. Throws what the wallet threw. */
  sendOne: (call: PortCall) => Promise<Hex>
  /** Asks the wallet to sign typed data, the page's own copy only. Throws what the wallet threw. */
  signTypedData: (typedData: PayerProofTypedData | ReceiveTypedData) => Promise<Hex>
}>

/** Moi's own reads of Base. Only nextGiftId, ethBalance and hasCode throw, when the chain does not answer. */
export type BuyChainPort = Readonly<{
  /** Chain time, the latest block's, in seconds; undefined when the chain does not answer. */
  now: () => Promise<bigint | undefined>
  nextGiftId: () => Promise<bigint>
  ethBalance: (owner: Address) => Promise<bigint>
  hasCode: (address: Address) => Promise<boolean>
  waitMined: (hash: Hex) => Promise<Mined>
  readBack: (hash: Hex, expect: ReadBackExpect) => Promise<ReadBack>
  giftByKey: (expect: ReadBackExpect, firstId: bigint) => Promise<ReadBack>
}>

export type BuyServerPort = Readonly<{
  price: typeof basePrice
  challenge: typeof baseChallenge
  quote: typeof baseQuote
  relay: typeof baseRelay
}>

/** The browser's list of gifts in the making. Each answers false when the browser would not keep the change. */
export type BuyStorePort = Readonly<{
  keep: (making: MakingGift) => boolean
  drop: (claimKey: Hex) => boolean
  finish: (making: MakingGift, giftId: bigint) => boolean
}>

export type BuyPorts = Readonly<{
  /** Moi's version 3 vault on Base, checksummed. */
  vault: Address
  /** The vault's approver, whose ServerOk the page checks. */
  approver: Address
  /** This page's own origin, which gift links are written for. */
  origin: string
  /** Moi's paymaster, set only when it pays this wallet's fee (sponsor.ts paymasterUrlFor). */
  paymasterUrl: string | undefined
  wallet: BuyWalletPort
  chain: BuyChainPort
  server: BuyServerPort
  store: BuyStorePort
}>

/** What the live wiring needs from the page: its origin, and the paymaster address when Moi pays this wallet's fee. */
export type LiveFacts = Readonly<{ origin: string; paymasterUrl?: string }>

/**
 * The ports for one Base purchase, wired to the connected wallet, Moi's reader for Base, Moi's server and this
 * browser's storage. The wallet is opened for Base once; a batch through Moi's paymaster opens it again with the
 * paymaster named, so the paymaster rides on that batch only. Throws what openWallet throws, and Error while the
 * registry names no version 3 vault on Base.
 */
export async function liveBuyPorts(connected: ConnectedWallet, facts: LiveFacts): Promise<BuyPorts> {
  const record = currentVaultOn(8453)
  if (record === null) throw new Error('Moi has no version 3 vault on Base.')
  const vault = record.address
  const wallet = await openWallet(connected, 8453)
  const sponsored = new Map<string, Promise<WalletPort>>()
  const withPaymaster = (paymasterUrl: string): Promise<WalletPort> => {
    const held = sponsored.get(paymasterUrl) ?? openWallet(connected, 8453, { paymasterUrl })
    sponsored.set(paymasterUrl, held)
    return held
  }
  const chain = baseBuyChain(vault)

  return {
    vault,
    approver: loadBaseEscrowRecord().approver,
    origin: facts.origin,
    paymasterUrl: facts.paymasterUrl === '' ? undefined : facts.paymasterUrl,
    wallet: {
      address: wallet.address,
      canBatch: () => wallet.canBatch(),
      async sendBatch(calls, accepted, paymasterUrl) {
        const port = paymasterUrl === undefined || paymasterUrl === '' ? wallet : await withPaymaster(paymasterUrl)
        // sendBatch hands the wallet only `to` and `data`; the gas on a GiftCall is not read on this path.
        return port.sendBatch(
          calls.map(({ to, data }) => ({ to, data, gas: 0n })),
          accepted,
        )
      },
      sendOne: (call) => wallet.sendOne(call),
      signTypedData: (typedData) => wallet.signTypedData(typedData as TypedDataDefinition),
    },
    chain: {
      now: () => chainTime(8453),
      nextGiftId: () => chain.nextGiftId(),
      ethBalance: (owner) => chain.ethBalance(owner),
      hasCode: (address) => chain.hasCode(address),
      waitMined: (hash) => chain.waitMined(hash),
      readBack: (hash, expect) => chain.readBack(hash, expect),
      giftByKey: (expect, firstId) => chain.giftByKey(expect, firstId),
    },
    server: { price: basePrice, challenge: baseChallenge, quote: baseQuote, relay: baseRelay },
    store: { keep: keepMaking, drop: dropMaking, finish: finishMaking },
  }
}
