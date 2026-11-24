// Not covered here: Privy's sign-in, the server's checks, or a claim landing on a chain (the Base package proves
// those against live networks). These tests prove the page's side of a claim: that the key signs exactly what
// the vault checks, that a reply is read strictly, and that every refusal the server can give has plain words.
import { readFileSync } from 'node:fs'
import { claimDigest, declineDigest, moiDomain, recoverStrict } from '@moi/base/eip712'
import { privateKeyToAddress } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { readAnswer, signClaim, signDecline } from '../src/lib/claimRequest.ts'
import { claimRefusal, declineRefusal, knowsClaimCode, knowsDeclineCode } from '../src/lib/claimWords.ts'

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
