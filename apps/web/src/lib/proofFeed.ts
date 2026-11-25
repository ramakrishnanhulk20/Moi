// The count of people who have received a stock through Moi, as the home page reads it from the server.

/** The count: still loading, ready with a whole number of people, or not readable. */
export type ProofFeed = { state: 'loading' } | { state: 'ready'; people: number } | { state: 'error' }

// A count above this is a broken reply, not a success, so the page shows nothing rather than a wild number.
const MOST_PEOPLE = 10_000_000

const ERROR: ProofFeed = Object.freeze({ state: 'error' })

/**
 * The count in the server's reply, or an error when the reply is not a count. The number must be a whole number
 * from 0 to 10,000,000 and the per-chain list must be there, so a refusal or a half-formed reply never shows up
 * as a figure on the page.
 */
export function readProofReply(reply: unknown): ProofFeed {
  if (typeof reply !== 'object' || reply === null) return ERROR
  const { people, chains } = reply as { people?: unknown; chains?: unknown }
  if (!Array.isArray(chains)) return ERROR
  if (typeof people !== 'number' || !Number.isInteger(people) || people < 0 || people > MOST_PEOPLE) return ERROR
  // JSON can carry a negative zero, which would print as "-0".
  if (Object.is(people, -0)) return ERROR
  return { state: 'ready', people }
}

/** Asks the server for the count once. Any failure, a refusal included, is an error and never a number. */
export async function fetchProof(): Promise<ProofFeed> {
  try {
    const response = await fetch('/api/proof', { headers: { accept: 'application/json' } })
    if (!response.ok) return ERROR
    return readProofReply(await response.json())
  } catch {
    return ERROR
  }
}
