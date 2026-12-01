// Not covered here: a real browser, Privy's sign-in widget, a click, the chain reads behind the page, or how any of it
// looks. These tests prove the decisions the new gift page makes: which links reach it, the sentence each chain's
// panel shows and the hash it sends, exactly what a claim posts, that a claim or a hand-back counts only on the
// vault's own event, that a stale go-ahead is retried once and no more, and the words of the states a gift can end in.
import { DECLARATION_V1, DECLARATION_V1_HASH } from '@moi/base/declaration'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { BNB_DECLARATION_V1, BNB_DECLARATION_V1_HASH } from '@moi/bnb/escrow/region'
import { handleClaimRequest, type GateDeps, type GateLogLine } from '@moi/escrow/gate'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { encodeAbiParameters, encodeEventTopics, getAddress, type Abi, type AbiEvent, type Address, type Hex } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import VaultGift from '../src/app/g/[chain]/[id]/[gift]/page.tsx'
import { GiftTerms } from '../src/components/claim/GiftTerms.tsx'
import { GiftClosed, runVaultDecline } from '../src/components/claim/VaultGiftPage.tsx'
import { SignedInClaim, runVaultClaim, type ClaimRun } from '../src/components/claim/VaultClaimPanel.tsx'
import { claimRefusal, declineRefusal, staleApprovalRetryLine } from '../src/lib/claimWords.ts'
import { declarationFor } from '../src/lib/vaultClaimRequest.ts'
import type { VaultChainId, VaultReader } from '../src/lib/vaultGiftRead.ts'
import { currentVaultOn, firstVaultOn } from '../src/lib/vaults.ts'

// Vitest here has no "@/" alias, so each module a component imports that way is handed the real file by its own path.
vi.mock('@/lib/claimKeyStore.ts', () => import('../src/lib/claimKeyStore.ts'))
vi.mock('@/lib/claimWords.ts', () => import('../src/lib/claimWords.ts'))
vi.mock('@/lib/giftLink.ts', () => import('../src/lib/giftLink.ts'))
vi.mock('@/lib/giftView.ts', () => import('../src/lib/giftView.ts'))
vi.mock('@/lib/vaultClaimRequest.ts', () => import('../src/lib/vaultClaimRequest.ts'))
vi.mock('@/lib/vaultGiftRead.ts', () => import('../src/lib/vaultGiftRead.ts'))
vi.mock('@/lib/vaults.ts', () => import('../src/lib/vaults.ts'))
vi.mock('@/components/gift/VMark.tsx', () => import('../src/components/gift/VMark.tsx'))
// The envelope scene is a 3D download that has nothing to say here.
vi.mock('@/components/gift/GiftStage.tsx', () => ({ ClaimGift: () => null }))
// The route is judged by what it hands to the page and the shell, so both are stand-ins the test can recognise.
const stands = vi.hoisted(() => ({ PageShell: () => null, VaultGiftPage: () => null }))
vi.mock('@/components/site/PageShell.tsx', () => ({ PageShell: stands.PageShell }))
vi.mock('@/components/claim/VaultGiftPage.tsx', () => ({ VaultGiftPage: stands.VaultGiftPage }))

function need<T>(value: T | null): T {
  if (value === null) throw new Error('The vault list is missing a vault these tests read.')
  return value
}

const BASE_V3 = need(currentVaultOn(8453)).address
const BNB_V3 = need(currentVaultOn(56)).address
const BASE_FIRST = need(firstVaultOn(8453)).address
const BNB_FIRST = need(firstVaultOn(56)).address
const SENDER = getAddress('0x96e854abddc5c618ca843956d1303017b586ab75')
const RECIPIENT = getAddress('0x2fbe5d18a830abf220ccf3c4e74253ef91496b41')
const OTHER = getAddress('0x1111111111111111111111111111111111111111')
const KEY: Hex = '0x00000000000000000000000000000000000000000000000000000000000000a1'
const TOKEN = 'privy-identity-token'
const TX: Hex = `0x${'ab'.repeat(32)}`
const ONE = 10n ** 18n

afterEach(() => {
  vi.unstubAllGlobals()
})

// What renderToStaticMarkup does to text, so a sentence can be looked for as it sits in the page.
const asHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#x27;')

type Page = Readonly<{ type: unknown; props: { children: { type: unknown; props: Record<string, unknown> } } }>

async function pageFor(chain: string, vault: string, gift: string): Promise<Page> {
  return (await VaultGift({ params: Promise.resolve({ chain, id: vault, gift }) })) as unknown as Page
}

async function notFoundFor(chain: string, vault: string, gift: string): Promise<boolean> {
  try {
    await VaultGift({ params: Promise.resolve({ chain, id: vault, gift }) })
    return false
  } catch (error) {
    return (error as { digest?: unknown }).digest === 'NEXT_HTTP_ERROR_FALLBACK;404'
  }
}

describe('the route', () => {
  it('a 5-segment link to a v3 vault renders the new page', async () => {
    for (const [chain, chainId, vault] of [
      ['base', 8453, BASE_V3],
      ['bnb', 56, BNB_V3],
    ] as const) {
      const page = await pageFor(chain, vault, '1')
      expect(page.type).toBe(stands.PageShell)
      expect(page.props.children.type).toBe(stands.VaultGiftPage)
      expect(page.props.children.props).toEqual({ chainId, vault, giftId: '1' })
    }
  })

  it('hands on a gift id as decimal text, however large', async () => {
    const huge = (2n ** 256n - 1n).toString()
    expect((await pageFor('base', BASE_V3, huge)).props.children.props.giftId).toBe(huge)
  })

  it('a link naming an old vault is not found', async () => {
    expect(await notFoundFor('base', BASE_FIRST, '1')).toBe(true)
    expect(await notFoundFor('bnb', BNB_FIRST, '1')).toBe(true)
  })

  it.each([
    ['a vault of Moi under the other chain word', 'bnb', BASE_V3, '1'],
    ['an address that is no vault of Moi', 'base', OTHER, '1'],
    ['a chain word the site does not know', 'solana', BASE_V3, '1'],
    ['a vault with a wrong checksum', 'base', BASE_V3.replace(/[a-f]/, (letter) => letter.toUpperCase()), '1'],
    ['gift number zero', 'base', BASE_V3, '0'],
    ['a gift number with a leading zero', 'base', BASE_V3, '01'],
    ['a gift number past uint256', 'bnb', BNB_V3, (2n ** 256n).toString()],
    ['a gift number that is not a number', 'bnb', BNB_V3, 'seven'],
  ])('is not found for %s', async (_, chain, vault, gift) => {
    expect(await notFoundFor(chain, vault, gift)).toBe(true)
  })

  it('a lowercase vault parses, and the page is handed the checksummed address', async () => {
    const base = await pageFor('base', BASE_V3.toLowerCase(), '7')
    expect(base.props.children.props).toEqual({ chainId: 8453, vault: BASE_V3, giftId: '7' })
    const bnb = await pageFor('bnb', BNB_V3.toLowerCase(), '7')
    expect(bnb.props.children.props).toEqual({ chainId: 56, vault: BNB_V3, giftId: '7' })
  })
})

const noop = () => undefined

const signedIn = (chainId: VaultChainId) =>
  createElement(SignedInClaim, {
    chainId,
    vault: chainId === 8453 ? BASE_V3 : BNB_V3,
    giftId: 1n,
    claimKey: KEY,
    who: 'friend@example.com',
    wallet: { address: RECIPIENT },
    signOut: noop,
    getToken: async () => TOKEN,
    refreshUser: async () => undefined,
    onProgress: noop,
    onNotice: noop,
    onMine: noop,
  })

type Posted = { path: string; body: Record<string, unknown> }
type Reply = Readonly<{ status: number; body: unknown }>

/** Answers each post with the next reply in the list, and the last one for every post after that. */
function serve(...replies: Reply[]) {
  const posted: Posted[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit) => {
      posted.push({ path, body: JSON.parse(String(init.body)) as Record<string, unknown> })
      const reply = replies[Math.min(posted.length, replies.length) - 1]
      if (reply === undefined) throw new Error('The test gave the stand-in server no reply.')
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } })
    }),
  )
  return posted
}

const relayedClaim: Reply = { status: 200, body: { kind: 'relayed', hash: TX, blockNumber: '40000000', amount: (2n * ONE).toString() } }
const refused = (code: string, status = 409): Reply => ({ status, body: { kind: 'refused', code } })

const vaultOf = (chainId: VaultChainId): Address => (chainId === 8453 ? BASE_V3 : BNB_V3)
const abiOf = (chainId: VaultChainId): Abi => (chainId === 8453 ? b20GiftVaultAbi : bStockGiftVaultAbi)

type Log = Readonly<{ address: Address; topics: Hex[]; data: Hex }>

/** A log as `address` would write `eventName` from the chain's vault ABI, encoded by the ABI itself. */
function eventLog(chainId: VaultChainId, address: Address, eventName: string, args: Record<string, unknown>): Log {
  const event = abiOf(chainId).find((item): item is AbiEvent => item.type === 'event' && item.name === eventName)
  if (event === undefined) throw new Error(`The ABI has no event ${eventName}.`)
  const indexed = Object.fromEntries(event.inputs.filter((input) => input.indexed).map((input) => [input.name, args[input.name ?? '']]))
  const plain = event.inputs.filter((input) => !input.indexed)
  return {
    address,
    topics: encodeEventTopics({ abi: [event], eventName, args: indexed } as never) as Hex[],
    data: encodeAbiParameters(plain, plain.map((input) => args[input.name ?? ''])),
  }
}

const claimedLog = (chainId: VaultChainId, address: Address, patch: Record<string, unknown> = {}) =>
  eventLog(chainId, address, 'GiftClaimed', { giftId: 1n, recipient: RECIPIENT, submitter: OTHER, amount: 2n * ONE, claimedSoFar: 1, ...patch })

const declinedLog = (chainId: VaultChainId, address: Address, patch: Record<string, unknown> = {}) =>
  eventLog(chainId, address, 'GiftDeclined', { giftId: 1n, sender: SENDER, amount: 2n * ONE, ...patch })

/** A reader whose only answer is one receipt. */
function readerWith(logs: readonly Log[], status: 'success' | 'reverted' = 'success'): VaultReader {
  return { waitForTransactionReceipt: async () => ({ status, blockNumber: 7n, logs }) } as unknown as VaultReader
}

function claimRun(patch: Partial<ClaimRun> = {}): ClaimRun {
  return {
    chainId: 56,
    vault: BNB_V3,
    giftId: 1n,
    claimKey: KEY,
    recipient: RECIPIENT,
    getToken: async () => TOKEN,
    refreshUser: async () => undefined,
    readEpoch: async () => 4n,
    onNotice: noop,
    onConfirming: noop,
    reader: readerWith([claimedLog(56, BNB_V3)]),
    ...patch,
  }
}

describe('the sign-in panel', () => {
  it('the BNB panel shows the approved sentence and sends its hash', async () => {
    expect(BNB_DECLARATION_V1_HASH).toBe('0x9cd271759d0ec01d44610565e818e8929e74d0d5f9cea260da14ddf108153b0f')
    expect(declarationFor(56)).toEqual({ text: BNB_DECLARATION_V1, hash: BNB_DECLARATION_V1_HASH })
    const html = renderToStaticMarkup(signedIn(56))
    expect(html).toContain(`<span>${asHtml(BNB_DECLARATION_V1)}</span>`)
    expect(html).toContain('the Netherlands, Japan')
    expect(html).not.toContain(asHtml(DECLARATION_V1))

    const posted = serve(refused('rate_limited', 429))
    await runVaultClaim(claimRun())
    expect(posted).toHaveLength(1)
    expect(posted[0]?.path).toBe('/api/bnb/claim')
    expect(posted[0]?.body.declarationHash).toBe(BNB_DECLARATION_V1_HASH)
  })

  it("the Base panel shows Base's own sentence and sends its hash", async () => {
    const html = renderToStaticMarkup(signedIn(8453))
    expect(html).toContain(`<span>${asHtml(DECLARATION_V1)}</span>`)
    expect(html).not.toContain('the Netherlands')

    const posted = serve(refused('rate_limited', 429))
    await runVaultClaim(claimRun({ chainId: 8453, vault: BASE_V3 }))
    expect(posted[0]?.path).toBe('/api/base/claim')
    expect(posted[0]?.body.declarationHash).toBe(DECLARATION_V1_HASH)
  })

  it('starts with the box unticked and the open button off, so nothing is sent until the sentence is ticked', () => {
    const html = renderToStaticMarkup(signedIn(56))
    expect(html).toMatch(/<input type="checkbox"(?![^>]*checked)[^>]*\/>/)
    expect(html).toMatch(/<button type="button" class="btn btn-gold" disabled="">Open my gift<\/button>/)
  })
})

// What the gate's own first step makes of a body: 'network_not_served' means its strict schema took every key and
// value, and the vault resolved to one of Moi's version 3 vaults, which no adapter in this test serves.
async function gateReads(body: unknown): Promise<string | undefined> {
  const lines: GateLogLine[] = []
  const deps = { adapters: [], log: (line: GateLogLine) => lines.push(line), clientAddress: () => undefined, failureKind: () => 'test' } as unknown as GateDeps
  await handleClaimRequest(deps, body, { headers: new Headers(), clientIp: '203.0.113.7' })
  return lines[0]?.detail
}

describe('what the claim posts', () => {
  it("the claim body is exactly the gate's keys with path relayer", async () => {
    for (const chainId of [8453, 56] as const) {
      const posted = serve(refused('rate_limited', 429))
      await runVaultClaim(claimRun({ chainId, vault: vaultOf(chainId), reader: undefined }))
      expect(posted).toHaveLength(1)
      const body = posted[0]?.body ?? {}
      expect(Object.keys(body).sort()).toEqual(['chainId', 'declarationHash', 'giftId', 'identityToken', 'keySignature', 'path', 'recipient', 'vault'])
      expect(body).toMatchObject({ chainId, vault: vaultOf(chainId), giftId: '1', recipient: RECIPIENT, identityToken: TOKEN, path: 'relayer' })
      expect(await gateReads(body)).toBe('network_not_served')
    }
  })

  it('reads the identity token again for each request, so the server never gets one an hour old', async () => {
    serve(refused('relay_failed:simulation_failed'), relayedClaim)
    const tokens = ['first-token', 'second-token']
    let asked = 0
    await runVaultClaim(claimRun({ readEpoch: epochs(4n, 5n), getToken: async () => tokens[asked++] ?? null }))
    expect(asked).toBe(2)
  })

  it('asks the sign-in for a fresh user once on sign_in_required, and no more', async () => {
    const posted = serve(refused('sign_in_required', 401), relayedClaim)
    const refresh = vi.fn(async () => undefined)
    const result = await runVaultClaim(claimRun({ refreshUser: refresh }))
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(posted).toHaveLength(2)
    expect(result).toEqual({ kind: 'claimed', hash: TX })

    const again = serve(refused('sign_in_required', 401))
    const stuck = await runVaultClaim(claimRun({ refreshUser: refresh }))
    expect(again).toHaveLength(2)
    expect(stuck).toEqual({ kind: 'refused', words: claimRefusal('sign_in_required') })
  })

  it('says sign_in_required without posting when the sign-in has no token', async () => {
    const posted = serve(relayedClaim)
    const result = await runVaultClaim(claimRun({ getToken: async () => null }))
    expect(posted).toHaveLength(0)
    expect(result).toEqual({ kind: 'refused', words: claimRefusal('sign_in_required') })
  })

  it("shows the gate's refusal as its own words, and says when it never heard back", async () => {
    serve(refused('chain_refused:approver_stopped'))
    expect(await runVaultClaim(claimRun())).toEqual({ kind: 'refused', words: claimRefusal('chain_refused:approver_stopped') })
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))))
    const lost = await runVaultClaim(claimRun())
    expect(lost.kind === 'refused' && lost.words.again === false && lost.words.text.startsWith('This page lost touch with Moi')).toBe(true)
  })
})

describe('a claim counts only after the vault\'s GiftClaimed', () => {
  it.each([8453, 56] as const)('is claimed on chain %i when the vault wrote GiftClaimed for this gift and wallet', async (chainId) => {
    serve(relayedClaim)
    const vault = vaultOf(chainId)
    let confirming = 0
    const result = await runVaultClaim(claimRun({ chainId, vault, reader: readerWith([claimedLog(chainId, vault)]), onConfirming: () => (confirming += 1) }))
    expect(result).toEqual({ kind: 'claimed', hash: TX })
    expect(confirming).toBe(1)
  })

  it.each([
    ['a GiftClaimed another contract wrote', [claimedLog(56, OTHER)]],
    ['a GiftClaimed the old vault wrote', [claimedLog(56, BNB_FIRST)]],
    ['a GiftClaimed for another gift', [claimedLog(56, BNB_V3, { giftId: 2n })]],
    ['a GiftClaimed to another wallet', [claimedLog(56, BNB_V3, { recipient: OTHER })]],
    ['a GiftDeclined and no GiftClaimed', [declinedLog(56, BNB_V3)]],
    ['no log at all', []],
  ])('is only unsure for %s, though Moi said it sent the claim', async (_, logs) => {
    serve(relayedClaim)
    expect(await runVaultClaim(claimRun({ reader: readerWith(logs) }))).toEqual({ kind: 'unsure' })
  })

  it('is unsure when no receipt comes in time', async () => {
    serve(relayedClaim)
    const waiting = { waitForTransactionReceipt: () => Promise.reject(new Error('timed out')) } as unknown as VaultReader
    expect(await runVaultClaim(claimRun({ reader: waiting }))).toEqual({ kind: 'unsure' })
  })

  it('is refused, with the chain-turned-it-down words, when the transaction was undone', async () => {
    serve(relayedClaim)
    expect(await runVaultClaim(claimRun({ reader: readerWith([], 'reverted') }))).toEqual({ kind: 'refused', words: claimRefusal('relay_failed:reverted') })
  })

  it('never looks at the chain after a refusal', async () => {
    serve(refused('gift_full'))
    let confirming = 0
    const result = await runVaultClaim(claimRun({ onConfirming: () => (confirming += 1) }))
    expect(result).toEqual({ kind: 'refused', words: claimRefusal('gift_full') })
    expect(confirming).toBe(0)
  })
})

/** An approvalEpoch reader that answers each value in turn, and the last one after that. */
function epochs(...values: (bigint | undefined)[]): () => Promise<bigint | undefined> {
  let at = 0
  return async () => values[Math.min(at++, values.length - 1)]
}

describe('a stale approval retries once', () => {
  it('sends the claim again with its line shown when the epoch moved, and lands it', async () => {
    const posted = serve(refused('relay_failed:simulation_failed'), relayedClaim)
    const notices: (string | null)[] = []
    const result = await runVaultClaim(claimRun({ readEpoch: epochs(4n, 5n), onNotice: (line) => notices.push(line) }))
    expect(posted).toHaveLength(2)
    expect(notices).toEqual([staleApprovalRetryLine('relay_failed:simulation_failed', 4n, 5n)])
    expect(notices[0]).toMatch(/Trying once more now/)
    expect(result).toEqual({ kind: 'claimed', hash: TX })
  })

  it('never sends a third time, and shows the simulation words when the second try fails the same way', async () => {
    const posted = serve(refused('relay_failed:simulation_failed'))
    const result = await runVaultClaim(claimRun({ readEpoch: epochs(4n, 5n, 6n, 7n) }))
    expect(posted).toHaveLength(2)
    expect(result).toEqual({ kind: 'refused', words: claimRefusal('relay_failed:simulation_failed') })
  })

  it.each([
    ['the epoch did not move', epochs(4n, 4n)],
    ['the epoch went back', epochs(4n, 3n)],
    ['the epoch could not be read before', epochs(undefined, 5n)],
    ['the epoch could not be read after', epochs(4n, undefined)],
  ])('does not retry when %s', async (_, readEpoch) => {
    const posted = serve(refused('relay_failed:simulation_failed'))
    const notices: (string | null)[] = []
    const result = await runVaultClaim(claimRun({ readEpoch, onNotice: (line) => notices.push(line) }))
    expect(posted).toHaveLength(1)
    expect(notices).toEqual([])
    expect(result).toEqual({ kind: 'refused', words: claimRefusal('relay_failed:simulation_failed') })
  })

  it('does not retry for any other refusal, even with the epoch moved', async () => {
    const posted = serve(refused('relay_failed:reverted'))
    await runVaultClaim(claimRun({ readEpoch: epochs(4n, 5n) }))
    expect(posted).toHaveLength(1)
  })

  it('reads the epoch before the claim goes out, and again only after a simulation failure', async () => {
    const readEpoch = vi.fn(epochs(4n, 5n))
    serve(relayedClaim)
    await runVaultClaim(claimRun({ readEpoch }))
    expect(readEpoch).toHaveBeenCalledTimes(1)
  })
})

describe('taken_back and claims_stopped show their words', () => {
  const draw = (standing: Parameters<typeof GiftClosed>[0]['standing'], drop = false, keeperWorking = false) =>
    renderToStaticMarkup(createElement(GiftClosed, { standing, drop, gift: null, keeperWorking }))

  it('shows "Taken back" with the sender-took-it line', () => {
    const html = draw('taken_back')
    expect(html).toContain('Taken back</h1>')
    expect(html).toContain('The sender took this gift back before it was opened. There is nothing waiting here now.')
    expect(html).toContain('A gift')
  })

  it('shows "Opening is paused" with the words for Moi having stopped claims', () => {
    const html = draw('claims_stopped')
    expect(html).toContain('Opening is paused</h1>')
    expect(html).toContain(asHtml(claimRefusal('chain_refused:approver_stopped').text))
  })

  it('keeps the old page words for every other end, and the way to send a gift of your own', () => {
    expect(draw('declined')).toContain('This gift was handed back.')
    expect(draw('full', true)).toContain('Every share in this drop has been opened.')
    expect(draw('closed', true)).toContain('A drop')
    expect(draw('missing')).toContain('There is no gift here.')
    for (const standing of ['taken_back', 'claims_stopped', 'claimed', 'refunded'] as const) expect(draw(standing)).toContain('href="/send"')
  })

  it('says a gift that ran out goes back by itself only while its chain keeper works, and that the sender can bring it back otherwise', () => {
    const working = draw('expired', false, true)
    expect(working).toContain('Nobody opened it in time. The shares go back to the sender by themselves.')
    expect(working).not.toContain('The sender can bring the shares back.')
    const notKnown = draw('expired')
    expect(notKnown).toContain('Nobody opened it in time. The sender can bring the shares back.')
    expect(notKnown).not.toContain('by themselves')
    // Every other end says the same either way.
    for (const standing of ['declined', 'taken_back', 'closed', 'refunded', 'missing'] as const) expect(draw(standing, false, true)).toBe(draw(standing))
  })
})

describe('the terms line under a gift', () => {
  const WHEN = 'Monday 5 January, 10:00'
  const terms = (keeperWorking: boolean) => renderToStaticMarkup(createElement(GiftTerms, { when: WHEN, keeperWorking }))

  it('says the shares return to the sender by themselves only while the chain keeper works', () => {
    expect(terms(true)).toBe(
      `<p class="gift-terms">Until it is opened, these shares sit in Moi’s vault on the chain, and the sender can take them back. If nobody opens the gift by ${WHEN}, they return to the sender by themselves.</p>`,
    )
  })

  it('keeps the sentence but ends it with the sender bringing them back while the keeper is not known to work', () => {
    expect(terms(false)).toBe(
      `<p class="gift-terms">Until it is opened, these shares sit in Moi’s vault on the chain, and the sender can take them back. If nobody opens the gift by ${WHEN}, it runs out and the sender can bring them back.</p>`,
    )
  })
})

describe('the hand-back', () => {
  const back = (patch: Partial<Parameters<typeof runVaultDecline>[0]> = {}) =>
    runVaultDecline({ chainId: 56, vault: BNB_V3, giftId: 1n, claimKey: KEY, sender: SENDER, reader: readerWith([declinedLog(56, BNB_V3)]), ...patch })

  it('counts as handed back only on the vault\'s own GiftDeclined to the sender', async () => {
    const posted = serve({ status: 200, body: { kind: 'relayed', hash: TX } })
    expect(await back()).toEqual({ kind: 'handed_back' })
    expect(Object.keys(posted[0]?.body ?? {}).sort()).toEqual(['chainId', 'giftId', 'keySignature', 'vault'])
    expect(posted[0]?.path).toBe('/api/bnb/decline')
  })

  it.each([
    ['another contract wrote it', [declinedLog(56, OTHER)]],
    ['it went to another wallet', [declinedLog(56, BNB_V3, { sender: OTHER })]],
    ['it was for another gift', [declinedLog(56, BNB_V3, { giftId: 2n })]],
    ['it was a claim', [claimedLog(56, BNB_V3)]],
  ])('is only unseen when %s, though Moi said it sent it', async (_, logs) => {
    serve({ status: 200, body: { kind: 'relayed', hash: TX } })
    expect(await back({ reader: readerWith(logs) })).toEqual({ kind: 'unseen' })
  })

  it('shows a gift too small for Moi to pay on as its words only, with one request and no wallet', async () => {
    const posted = serve(refused('gas_not_sponsored'))
    const result = await back()
    expect(posted).toHaveLength(1)
    expect(result).toEqual({ kind: 'refused', words: declineRefusal('gas_not_sponsored') })
    expect(declineRefusal('gas_not_sponsored').again).toBe(false)
  })

  it('words a relayer failure as a hand-back, never as a claim', async () => {
    serve(refused('relay_failed:simulation_failed'))
    const result = await back()
    expect(result.kind === 'refused' && result.words.text).toMatch(/hand-back/)
    expect(result.kind === 'refused' && result.words.text).not.toMatch(/claim/)
  })

  it('says the chain turned it down when the transaction was undone', async () => {
    serve({ status: 200, body: { kind: 'relayed', hash: TX } })
    expect(await back({ reader: readerWith([], 'reverted') })).toEqual({ kind: 'refused', words: declineRefusal('relay_failed:reverted') })
  })
})
