'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { getAddress, isAddress } from 'viem'
import { BREAK_GIFTS, type BreakChain } from '@/lib/breakGifts.ts'
import { BreakUnavailable, readBreakGift, runBreak, sanctionedAddress, type BreakGiftRead, type BreakOutcome, type BreakScenario } from '@/lib/breakSim.ts'
import { shortAddress } from '@/lib/vaults.ts'
import { BreakLive, BreakResult, CHAIN_NAMES, formatAmount, unavailableWords, utcDateTime, type CheckedAddress } from './BreakResult.tsx'

type GiftRead =
  | Readonly<{ kind: 'reading' }>
  | Readonly<{ kind: 'none' }>
  | Readonly<{ kind: 'read'; gift: BreakGiftRead }>
  | Readonly<{ kind: 'unavailable'; reason: string }>

type Shown = Readonly<{ outcome: BreakOutcome; checked: CheckedAddress | null }>

const SCENARIOS: readonly BreakScenario[] = ['claim_ok', 'claim_sanctioned', 'claim_expired', 'take_back_stranger', 'decline_wrong_key', 'refund_after_expiry']

// Every run but the two expiry runs leaves the vault's clock where the chain has it.
const REAL_CLOCK: readonly BreakScenario[] = ['claim_ok', 'claim_sanctioned', 'take_back_stranger', 'decline_wrong_key']

const ROWS: Readonly<Record<BreakScenario, Readonly<{ label: string; line: string }>>> = {
  claim_ok: { label: 'Open it to a normal address', line: 'A claim with a valid key to an ordinary wallet.' },
  claim_sanctioned: { label: 'Open it to a sanctioned address', line: 'The stock token’s own list decides.' },
  claim_expired: { label: 'Open it after it runs out', line: 'The clock is moved past the gift’s end.' },
  take_back_stranger: { label: 'Take it back as a stranger', line: 'A wallet that did not send the gift asks for it back.' },
  decline_wrong_key: { label: 'Hand it back without its key', line: 'A hand-back signed by a key that is not the gift’s.' },
  refund_after_expiry: { label: 'Let it run out, then take it back', line: 'Anyone may send this once the time is up.' },
}

/**
 * The chain's own clock as the page last saw it: the block time the gift was read at, replaced by the newest run's
 * time when that is later. Only runs that leave the clock alone read the chain's real time; the two expiry runs move
 * the clock past the gift's end, so they say nothing about it.
 */
export function chainClock(readTime: bigint | null, shown: Readonly<Record<BreakScenario, Shown | null>>): bigint | null {
  let latest = readTime
  for (const scenario of REAL_CLOCK) {
    const entry = shown[scenario]
    const time = entry === null ? null : entry.outcome.blockTime
    if (time !== null && (latest === null || time > latest)) latest = time
  }
  return latest
}

// chainTime is the chain's own clock in Unix seconds as the page last saw it, or null when it has not seen it.
type FactsProps = Readonly<{ chain: BreakChain; read: GiftRead; chainTime: bigint | null; onAgain: () => void }>

/** The line under the chain's name: the gift as the chain holds it, or why it cannot be shown yet. */
export function BreakFacts({ chain, read, chainTime, onAgain }: FactsProps) {
  const name = CHAIN_NAMES[chain]
  if (read.kind === 'reading') {
    return (
      <p className="break-facts" role="status">
        Reading the gift from the chain.
      </p>
    )
  }
  if (read.kind === 'none') {
    return <p className="break-facts">Moi&rsquo;s demo gift on {name} is being set up.</p>
  }
  if (read.kind === 'unavailable') {
    return (
      <p className="break-facts" role="status">
        The chain&rsquo;s public node did not answer just now ({unavailableWords(read.reason)}). Try again in a minute.{' '}
        <button type="button" className="proof-link" onClick={onAgain}>
          Try again
        </button>
      </p>
    )
  }
  const { gift } = read
  const giftId = BREAK_GIFTS[chain].giftId
  // The vault treats a gift as run out from the moment of its expiry, so the line changes tense at that moment.
  const runOut = chainTime !== null && chainTime >= gift.expiry
  return (
    <>
      <p className="break-facts">
        {`Gift ${giftId === null ? '' : giftId.toString()} · ${formatAmount(gift.amount, gift.decimals)} ${gift.symbol} · sent by ${shortAddress(gift.sender)} · ${runOut ? 'ran out' : 'runs out'} ${utcDateTime(gift.expiry)}`}
      </p>
      {gift.state !== 'Open' ? (
        <p className="break-facts">This demo gift is no longer open, so the vault refuses every claim on it. The real hand-back below shows how it ended.</p>
      ) : null}
    </>
  )
}

/** One chain's card: its gift read live from the chain, and the six runs a visitor can try on it. */
export function BreakCard({ chain }: Readonly<{ chain: BreakChain }>) {
  const target = BREAK_GIFTS[chain]
  const name = CHAIN_NAMES[chain]
  const ids = useId()
  const [read, setRead] = useState<GiftRead>(target.giftId === null ? { kind: 'none' } : { kind: 'reading' })
  // Bumped by "Try again" to make the card read the gift once more.
  const [attempt, setAttempt] = useState(0)
  const [running, setRunning] = useState<BreakScenario | null>(null)
  const [shown, setShown] = useState<Readonly<Record<BreakScenario, Shown | null>>>({
    claim_ok: null,
    claim_sanctioned: null,
    claim_expired: null,
    take_back_stranger: null,
    decline_wrong_key: null,
    refund_after_expiry: null,
  })
  const [typed, setTyped] = useState('')
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    if (BREAK_GIFTS[chain].giftId === null) return
    let live = true
    readBreakGift(chain).then(
      (gift) => {
        if (live) setRead(gift === null ? { kind: 'none' } : { kind: 'read', gift })
      },
      (err: unknown) => {
        if (live) setRead({ kind: 'unavailable', reason: err instanceof BreakUnavailable ? err.kind : 'bad_answer' })
      },
    )
    return () => {
      live = false
    }
  }, [chain, attempt])

  const again = () => {
    setRead({ kind: 'reading' })
    setAttempt((tries) => tries + 1)
  }

  const address = typed.trim()
  const addressOk = address === '' || isAddress(address, { strict: false })
  const gift = read.kind === 'read' ? read.gift : null

  async function run(scenario: BreakScenario) {
    if (running !== null || gift === null) return
    const recipient = scenario === 'claim_sanctioned' && address !== '' ? getAddress(address) : undefined
    setRunning(scenario)
    setShown((now) => ({ ...now, [scenario]: null }))
    const outcome = await runBreak(chain, scenario, recipient === undefined ? undefined : { recipient })
    // The list is read once more after the run, so the page can say what it said about this address.
    const checked = scenario === 'claim_sanctioned' && outcome.result !== 'unavailable' ? await sanctionedAddress(chain, recipient).catch(() => null) : null
    if (!mounted.current) return
    setShown((now) => ({ ...now, [scenario]: { outcome, checked } }))
    setRunning(null)
  }

  const chainTime = chainClock(gift === null ? null : gift.time, shown)

  const titleId = `${ids}-title`
  const inputId = `${ids}-address`
  const errorId = `${ids}-address-error`

  return (
    <article className="break-card" aria-labelledby={titleId}>
      <h2 className="proof-h2 break-chain" id={titleId}>
        {name}
      </h2>
      <BreakFacts chain={chain} read={read} chainTime={chainTime} onAgain={again} />
      <p className="break-vault">
        <a href={`${target.explorer}/address/${target.vault}`} target="_blank" rel="noreferrer">
          See the vault<span className="proof-sr"> on {name}</span>
        </a>
      </p>

      <ul className="break-rows">
        {SCENARIOS.map((scenario) => {
          const row = ROWS[scenario]
          const labelId = `${ids}-${scenario}-label`
          const buttonId = `${ids}-${scenario}-run`
          const result = shown[scenario]
          const stuck = gift === null || running !== null || (scenario === 'claim_sanctioned' && !addressOk)
          return (
            <li className="break-row" key={scenario}>
              <div className="break-row-main">
                <div className="break-row-text">
                  <p className="break-row-label" id={labelId}>
                    {row.label}
                  </p>
                  <p className="break-row-line">{row.line}</p>
                </div>
                <button
                  type="button"
                  id={buttonId}
                  className="btn btn-ink btn-small break-run"
                  aria-labelledby={`${buttonId} ${labelId}`}
                  aria-busy={running === scenario}
                  disabled={stuck}
                  onClick={() => void run(scenario)}
                >
                  {running === scenario ? 'Running' : 'Run it'}
                </button>
              </div>

              {scenario === 'claim_sanctioned' ? (
                <div className="break-field">
                  <label htmlFor={inputId}>Or try any address</label>
                  <input
                    id={inputId}
                    className="break-input"
                    type="text"
                    value={typed}
                    placeholder="0x…"
                    spellCheck={false}
                    autoComplete="off"
                    autoCapitalize="off"
                    aria-invalid={!addressOk}
                    aria-describedby={addressOk ? undefined : errorId}
                    onChange={(event) => setTyped(event.target.value)}
                  />
                  {addressOk ? null : (
                    <p className="break-error" id={errorId}>
                      That is not an address.
                    </p>
                  )}
                </div>
              ) : null}

              <BreakLive>{result !== null && gift !== null ? <BreakResult outcome={result.outcome} gift={gift} checked={result.checked} /> : null}</BreakLive>
            </li>
          )
        })}
      </ul>
    </article>
  )
}
