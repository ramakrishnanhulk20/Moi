// How far a scan may trail the chain's newest block before the proof page says it is still counting. A scan is never
// exactly at the newest block: the chain moves on between the scan and the reading of its head. So a short gap is
// not worth a line, and a long one is.

/** The most blocks a scan may trail by on BNB Chain, which makes blocks faster than the other chains. */
const BNB_MOST_BEHIND = 400n
/** The most blocks a scan may trail by on every other chain, Base included. */
const MOST_BEHIND = 150n

const BNB_CHAIN_ID = 56

type Scan = Readonly<{ chainId: number; complete: boolean; scannedTo: string | bigint; latest: string | bigint }>

/** True when a chain's line should say "Still counting": the scan is not complete and trails the newest block by more than its allowance. */
export function stillCounting(line: Scan): boolean {
  if (line.complete) return false
  const gap = BigInt(line.latest) - BigInt(line.scannedTo)
  return gap > (line.chainId === BNB_CHAIN_ID ? BNB_MOST_BEHIND : MOST_BEHIND)
}
