// Not covered here: Privy's sign-in, the server's checks, or a claim landing on a chain (the Base package proves
// those against live networks). These tests prove the page's side of a claim: that the key signs exactly what
// the vault checks, that a reply is read strictly, and that every refusal the server can give has plain words.
import { readFileSync } from 'node:fs'
import { claimDigest, declineDigest, moiDomain, recoverStrict } from '@moi/base/eip712'
import { privateKeyToAddress } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { readAnswer, signClaim, signDecline } from '../src/lib/claimRequest.ts'
import { claimRefusal, declineRefusal, knowsClaimCode, knowsDeclineCode, staleApprovalRetryLine } from '../src/lib/claimWords.ts'

const KEY = '0x00000000000000000000000000000000000000000000000000000000000000a1'
const VAULT = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const RECIPIENT = '0x1111111111111111111111111111111111111111'
const route = { chainId: 84532, giftId: 259n } as const

describe('what the key signs', () => {
  it('signs the claim digest the vault checks, for this gift and this wallet', async () => {
    const signature = await signClaim(KEY, route, VAULT, RECIPIENT)
    const digest = claimDigest(moiDomain(route.chainId, VAULT), route.giftId, RECIPIENT)
    expect(await recoverStrict(digest, signature)).toBe(privateKeyToAddress(KEY))
  })

  it('does not sign for another wallet, another gift or another vault', async () => {
    const signature = await signClaim(KEY, route, VAULT, RECIPIENT)
    const others = [
      claimDigest(moiDomain(route.chainId, VAULT), route.giftId, '0x2222222222222222222222222222222222222222'),
      claimDigest(moiDomain(route.chainId, VAULT), 260n, RECIPIENT),
      claimDigest(moiDomain(8453, VAULT), route.giftId, RECIPIENT),
      claimDigest(moiDomain(route.chainId, '0x3333333333333333333333333333333333333333'), route.giftId, RECIPIENT),
    ]
    for (const digest of others) expect(await recoverStrict(digest, signature)).not.toBe(privateKeyToAddress(KEY))
  })

  it('signs the decline digest the vault checks', async () => {
    const signature = await signDecline(KEY, route, VAULT)
    expect(await recoverStrict(declineDigest(moiDomain(route.chainId, VAULT), route.giftId), signature)).toBe(privateKeyToAddress(KEY))
  })
})

describe('readAnswer', () => {
  const hash = `0x${'ab'.repeat(32)}`

  it('reads a relayed claim and a refusal', () => {
    expect(readAnswer({ kind: 'relayed', hash, blockNumber: '5', amount: '1000000' })).toEqual({ kind: 'relayed', hash })
    expect(readAnswer({ kind: 'refused', code: 'rate_limited' })).toEqual({ kind: 'refused', code: 'rate_limited' })
    expect(readAnswer({ kind: 'refused', code: 'chain_refused:not_open_yet' })).toEqual({ kind: 'refused', code: 'chain_refused:not_open_yet' })
  })

  it.each([
    ['nothing', null],
    ['text', 'relayed'],
    ['a relayed reply with no hash', { kind: 'relayed' }],
    ['a relayed reply with a short hash', { kind: 'relayed', hash: '0xabc' }],
    ['a refusal with no code', { kind: 'refused' }],
    ['a refusal whose code is a sentence', { kind: 'refused', code: 'Insufficient funds for gas' }],
    ['a refusal whose code carries markup', { kind: 'refused', code: '<b>no</b>' }],
    ['a kind it was never taught', { kind: 'approved', approval: '0x', deadline: '1' }],
  ])('answers unreachable for %s', (_, reply) => {
    expect(readAnswer(reply)).toEqual({ kind: 'unreachable' })
  })
})

describe('refusal words', () => {
  const architecture = readFileSync(new URL('../../../chains/base/ARCHITECTURE.md', import.meta.url), 'utf8')
  const row = (start: string) => {
    const line = architecture.split('\n').find((entry) => entry.startsWith(start))
    if (line === undefined) throw new Error(`The architecture note has no row starting ${start}`)
    return [...line.slice(start.length).matchAll(/`([a-z_:<> ]+)`/g)].map((match) => match[1] ?? '')
  }
  const chain = row('| chain code |')
  const relay = row('| relay code |')
  const expand = (codes: string[]) =>
    codes.flatMap((code) =>
      code === 'chain_refused:<chain code>' ? chain.map((sub) => `chain_refused:${sub}`) : code === 'relay_failed:<relay code>' ? relay.map((sub) => `relay_failed:${sub}`) : [code],
    )

  it('has its own words for every code the claim route can answer', () => {
    const codes = expand(row('| `handleClaimRequest` |'))
    expect(codes.length).toBeGreaterThan(40)
    expect(codes.filter((code) => !knowsClaimCode(code))).toEqual([])
  })

  it('has its own words for every code the decline route can answer', () => {
    const codes = expand(row('| `handleDeclineRequest` |'))
    expect(codes.length).toBeGreaterThan(15)
    expect(codes.filter((code) => !knowsDeclineCode(code))).toEqual([])
  })

  it('never says a gift goes back by itself, only who can bring it back, since that is true whether or not a keeper runs', () => {
    expect(claimRefusal('blocked_place').text).toBe(
      'These stock tokens cannot be received in the country you are in, so this gift cannot be opened here. It stays safe, and the sender can bring it back.',
    )
    expect(claimRefusal('over_cap').text).toBe('This gift is worth more than Moi is allowed to hand over. It stays safe, and the sender can bring it back.')
    expect(claimRefusal('chain_refused:too_close_to_expiry').text).toBe('This gift is about to run out, too soon to open it safely. Once it does, the sender can bring it back.')
    expect(declineRefusal('chain_refused:too_close_to_expiry').text).toBe(claimRefusal('chain_refused:too_close_to_expiry').text)
    expect(declineRefusal('not_a_personal_gift').text).toBe(
      'A drop cannot be handed back by one person. Leave it: your share stays for someone else to open, and the sender can bring back what nobody opens.',
    )
    expect(declineRefusal('gas_not_sponsored').text).toBe('This gift is too small for Moi to pay the network fee on it. Leave it, and once it runs out the sender can bring it back.')
    for (const words of [claimRefusal('blocked_place'), claimRefusal('over_cap'), claimRefusal('chain_refused:too_close_to_expiry'), declineRefusal('not_a_personal_gift'), declineRefusal('gas_not_sponsored')]) {
      expect(words.text).not.toMatch(/returns? to the sender|comes? back|goes back|by itself|by themselves/i)
    }
  })

  it('falls back to a plain try-again for a code it was never taught', () => {
    expect(knowsClaimCode('brand_new_code')).toBe(false)
    expect(claimRefusal('brand_new_code').again).toBe(true)
    expect(declineRefusal('chain_refused:brand_new').text).toMatch(/try again/)
  })

  it('never offers another try where one cannot help', () => {
    for (const code of ['blocked_place', 'slot_taken', 'gift_full', 'bad_key_signature', 'chain_refused:gift_not_open', 'relay_failed:timeout']) {
      expect(claimRefusal(code).again).toBe(false)
    }
  })
})

describe('version 3 refusal words', () => {
  // The escrow package's refusal unions, read from its own source, so a code added there is walked here at once.
  // ApproverRefusal is approver.ts's RefusalCode.
  const UNIONS: Readonly<Record<string, string>> = { GateRefusal: 'gate.ts', RefusalCode: 'approver.ts', RelayRefusalCode: 'adapter.ts', DeclineRefusal: 'decline.ts' }
  const codesOf = (name: string): string[] => {
    const file = UNIONS[name]
    if (file === undefined) throw new Error(`The walk does not know where ${name} lives.`)
    const lines = readFileSync(new URL(`../../../chains/escrow/core/src/${file}`, import.meta.url), 'utf8').split('\n')
    const start = lines.findIndex((line) => line.trimEnd() === `export type ${name} =`)
    if (start < 0) throw new Error(`${file} declares no ${name}.`)
    const codes: string[] = []
    for (const line of lines.slice(start + 1)) {
      const member = /^\s*\|\s*(.+?)\s*$/.exec(line)?.[1]
      if (member === undefined) break
      const literal = /^'([a-z_]+)'$/.exec(member)
      const template = /^`([a-z_]+):\$\{(\w+)\}`$/.exec(member)
      if (literal?.[1] !== undefined) codes.push(literal[1])
      else if (template?.[1] !== undefined && template[2] !== undefined) codes.push(...codesOf(template[2]).map((code) => `${template[1]}:${code}`))
      else throw new Error(`${name} has a member the walk cannot read: ${member}`)
    }
    if (codes.length === 0) throw new Error(`${name} has no members the walk could read.`)
    return codes
  }
  // What the v3 routes' frame answers before or around a handler (apps/web/src/server/escrow/frame.ts).
  const FRAME = ['bad_request', 'unavailable', 'server_error']
  // What the claim route answers before the gate while the vault's purchase alarm is raised (purchaseAlarm.ts).
  const ALARM_RAISED = 'alarm_raised'
  const claimCodes = [...codesOf('GateRefusal'), ...FRAME, ALARM_RAISED]
  const declineCodes = [...codesOf('DeclineRefusal'), ...FRAME]
  const relayCodes = codesOf('RelayRefusalCode')
  // The long dash the house rules ban, built from its code so this file never holds one.
  const LONG_DASH = String.fromCharCode(8212)

  it('every gate and decline code has words', () => {
    expect(claimCodes).toContain('chain_refused:approver_stopped')
    expect(claimCodes).toContain('chain_refused:unknown_vault')
    expect(claimCodes).toContain('chain_refused:deadline_too_far')
    expect(claimCodes).toContain('chain_refused:bad_approval_signature')
    expect(claimCodes).toContain('relay_failed:simulation_failed')
    expect(declineCodes).toContain('relay_failed:timeout')
    expect(codesOf('RefusalCode').length).toBeGreaterThan(15)
    expect(relayCodes.length).toBeGreaterThan(8)
    expect(claimCodes.length).toBeGreaterThan(40)
    expect(declineCodes.length).toBeGreaterThan(15)
    expect(claimCodes.filter((code) => !knowsClaimCode(code))).toEqual([])
    expect(declineCodes.filter((code) => !knowsDeclineCode(code))).toEqual([])
  })

  it('a hand-back relay failure never says claim', () => {
    for (const code of relayCodes) {
      expect(knowsDeclineCode(`relay_failed:${code}`)).toBe(true)
      expect(declineRefusal(`relay_failed:${code}`).text).not.toMatch(/claim/i)
    }
    for (const code of declineCodes) expect(declineRefusal(code).text).not.toMatch(/claim/i)
    expect(declineRefusal('relay_failed:timeout').text).toMatch(/hand-back/)
    expect(claimRefusal('relay_failed:timeout').text).toBe('The claim was sent but has not been confirmed yet. Wait a minute, then reload the page before trying again.')
  })

  it('words every v3 code in short plain sentences with no long dash', () => {
    for (const text of [...claimCodes.map((code) => claimRefusal(code).text), ...declineCodes.map((code) => declineRefusal(code).text)]) {
      expect(text).not.toContain(LONG_DASH)
      expect(text.length).toBeLessThan(200)
    }
    expect(claimRefusal('chain_refused:approver_stopped').again).toBe(false)
    expect(claimRefusal('unavailable').again).toBe(true)
  })

  it('says opening is paused on this chain while the purchase alarm is raised, and that trying later can help', () => {
    expect(claimRefusal(ALARM_RAISED)).toEqual({
      text: 'Moi has paused opening gifts on this chain while it checks a purchase it did not expect. This gift is safe in the vault. Try again later.',
      again: true,
    })
  })

  it('shows the stale approval line only when the approval went stale', () => {
    const line = staleApprovalRetryLine('relay_failed:simulation_failed', 3n, 4n)
    expect(line).toMatch(/Trying once more/)
    expect(line).not.toContain(LONG_DASH)
    expect(staleApprovalRetryLine('relay_failed:simulation_failed', 3n, 3n)).toBeNull()
    expect(staleApprovalRetryLine('relay_failed:simulation_failed', 4n, 3n)).toBeNull()
    expect(staleApprovalRetryLine('relay_failed:simulation_failed', undefined, 4n)).toBeNull()
    expect(staleApprovalRetryLine('relay_failed:reverted', 3n, 4n)).toBeNull()
    expect(staleApprovalRetryLine('chain_refused:approver_stopped', 3n, 4n)).toBeNull()
  })
})

describe('refusal words lookup', () => {
  it('a code named like an inherited property gets the fallback words', () => {
    for (const code of ['constructor', 'toString', '__proto__', 'chain_refused:constructor', 'relay_failed:hasOwnProperty']) {
      expect(claimRefusal(code), code).toEqual(claimRefusal('brand_new_code'))
      expect(declineRefusal(code), code).toEqual(declineRefusal('brand_new_code'))
    }
  })
})
