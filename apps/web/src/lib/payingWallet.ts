/** The two things about a connected wallet that choosing the paying one needs. */
export type WalletEntry = Readonly<{ address: string; walletClientType: string }>

/** Where the wallets a sender has dropped are kept, as lowercase addresses in a JSON list. */
export const DROPPED_KEY = 'moi:dropped-wallets'

const sameAddress = (one: string, other: string): boolean => one.toLowerCase() === other.toLowerCase()

/**
 * The wallet that pays: a wallet of the sender's own, never one Moi made, and never one the sender dropped.
 * With `must`, only that wallet will do, and the answer is null when it is not connected. Otherwise the wallet
 * the sender last connected wins, then the first one left.
 */
export function pickPayingWallet<W extends WalletEntry>(wallets: readonly W[], chosen: string | null, dropped: readonly string[], must?: string | null): W | null {
  const candidates = wallets.filter((entry) => entry.walletClientType !== 'privy' && !dropped.some((address) => sameAddress(address, entry.address)))
  if (must !== undefined && must !== null) return candidates.find((entry) => sameAddress(entry.address, must)) ?? null
  if (chosen !== null) {
    const picked = candidates.find((entry) => sameAddress(entry.address, chosen))
    if (picked !== undefined) return picked
  }
  return candidates[0] ?? null
}

function area(): Storage | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

/** The dropped wallets, as lowercase addresses. A missing, broken or blocked store reads as none. */
export function readDropped(): string[] {
  try {
    const text = area()?.getItem(DROPPED_KEY)
    if (text === null || text === undefined) return []
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is string => typeof entry === 'string').map((entry) => entry.toLowerCase())
  } catch {
    return []
  }
}

/** Saves the dropped wallets. A browser that blocks site data forgets them when the page closes, and the page carries on. */
export function writeDropped(list: readonly string[]): void {
  try {
    area()?.setItem(DROPPED_KEY, JSON.stringify([...new Set(list.map((entry) => entry.toLowerCase()))]))
  } catch {
    // The wallet is still dropped for as long as this page is open.
  }
}
