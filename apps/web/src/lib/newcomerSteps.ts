// Where a newcomer stands on the way to a sent gift: a wallet, USDC in it, then the send. The page ticks these
// off from what it can see (the wallet, the chain's balance, the finished gift), never from a button.

export type NewcomerFacts = Readonly<{
  walletConnected: boolean
  /** USDC the wallet holds on Base in USDC units, or null while it is not known (no wallet, or the chain did not answer). */
  usdcHeld: bigint | null
  /** The gift's total in USDC units, or undefined while the form is not right yet. */
  giftTotal: bigint | undefined
  sent: boolean
}>

export type StepState = 'waiting' | 'current' | 'done'

/** The three steps in order. The first one not done is the current step and the later ones wait. */
export function newcomerSteps(facts: NewcomerFacts): [StepState, StepState, StepState] {
  const done = [facts.walletConnected, facts.usdcHeld !== null && facts.giftTotal !== undefined && facts.usdcHeld >= facts.giftTotal, facts.sent]
  const first = done.indexOf(false)
  const state = (index: number): StepState => (index < first || first === -1 ? 'done' : index === first ? 'current' : 'waiting')
  return [state(0), state(1), state(2)]
}
