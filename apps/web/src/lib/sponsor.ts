import type { Address } from 'viem'

// Whether Moi will pay the network fee of a passkey wallet's gift. The server decides; this page only asks, and
// anything it cannot read as a clear yes is read as a no, so the page never promises a fee it may not pay.

/** 'unknown' is the state before the question was asked. `left` is the gifts this wallet may still have sponsored today, or null when no per-wallet count applies. */
export type Sponsor = Readonly<{ state: 'unknown' }> | Readonly<{ state: 'available'; left: number | null }> | Readonly<{ state: 'unavailable' }>

/** Where the paymaster answers, and the path a passkey wallet is given to ask it for sponsorship. */
export const PAYMASTER_PATH = '/api/base/paymaster'

/** Base's main network. Moi's paymaster runs there and nowhere else. */
export const BASE_MAINNET = 8453

/** What Privy reports as `walletClientType` for the wallet a person makes with a passkey (Base Account). */
export const PASSKEY_WALLET = 'base_account'

const UNAVAILABLE: Sponsor = { state: 'unavailable' }

/**
 * Reads the server's reply. Available only for `{ kind: 'sponsor', available: true, perSenderLeft }` where
 * perSenderLeft is a whole number of zero or more, or null. Other fields are ignored; a reply that lacks one of
 * these three, or says anything else, is 'unavailable'.
 */
export function readSponsorReply(reply: unknown): Sponsor {
  if (typeof reply !== 'object' || reply === null) return UNAVAILABLE
  const { kind, available, perSenderLeft } = reply as { kind?: unknown; available?: unknown; perSenderLeft?: unknown }
  if (kind !== 'sponsor' || available !== true) return UNAVAILABLE
  if (perSenderLeft === null) return { state: 'available', left: null }
  if (typeof perSenderLeft === 'number' && Number.isInteger(perSenderLeft) && perSenderLeft >= 0) return { state: 'available', left: perSenderLeft }
  return UNAVAILABLE
}

/** Asks the server whether Moi pays the fee, for one wallet when its address is given. A failed ask is 'unavailable'. */
export async function fetchSponsor(sender?: Address): Promise<Sponsor> {
  try {
    const response = await fetch(sender === undefined ? PAYMASTER_PATH : `${PAYMASTER_PATH}?sender=${sender}`, { cache: 'no-store' })
    if (!response.ok) return UNAVAILABLE
    return readSponsorReply(await response.json())
  } catch {
    return UNAVAILABLE
  }
}

/** True when Moi will pay: the server said yes and, if it counts per wallet, this wallet has a gift left today. */
export function sponsorPays(sponsor: Sponsor): boolean {
  return sponsor.state === 'available' && (sponsor.left === null || sponsor.left > 0)
}

/**
 * The paymaster address to hand a wallet with its batch, or undefined when the wallet must pay its own fee. All
 * three must hold: the stock is on Base's main network, the wallet is the passkey wallet, and Moi will pay.
 */
export function paymasterUrlFor(facts: Readonly<{ chainId: number; walletClientType: string; sponsor: Sponsor; origin: string }>): string | undefined {
  if (facts.chainId !== BASE_MAINNET || facts.walletClientType !== PASSKEY_WALLET || !sponsorPays(facts.sponsor)) return undefined
  return `${facts.origin}${PAYMASTER_PATH}`
}
