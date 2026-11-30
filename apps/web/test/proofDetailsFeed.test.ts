// Not covered here: the two routes and the chain scans behind them (proofCount.test.ts), and how the page draws
// what it reads (checked by eye in a browser). These tests hold what the page accepts from the server: a reply
// that is exactly the shape it expects, or an error for the whole reply, never a guessed value.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchProofPage, readProofCountReply, readProofDetailsReply, vaultName } from '../src/lib/proofDetailsFeed.ts'
import { currentVaultOn, firstVaultOn, type VaultRecord } from '../src/lib/vaults.ts'

const need = (record: VaultRecord | null): VaultRecord => {
  if (record === null) throw new Error('A vault this test needs is missing from vaults.ts.')
  return record
}
const BNB_FIRST = need(firstVaultOn(56)).address
const BNB_NEW = need(currentVaultOn(56)).address
const BASE_FIRST = need(firstVaultOn(8453)).address
const BASE_NEW = need(currentVaultOn(8453)).address

const countLine = {
  chainId: 56,
  chain: 'BNB Chain',
  vault: BNB_FIRST,
  people: 9,
  peopleFromTeamGifts: 9,
  claims: 13,
  scannedTo: '135654911',
  latest: '135654926',
  complete: true,
}
const baseLine = {
  chainId: 8453,
  chain: 'Base',
  vault: BASE_FIRST,
  people: 0,
  peopleFromTeamGifts: 0,
  claims: 1,
  scannedTo: '62096826',
  latest: '62096836',
  complete: false,
  reason: 'catching_up',
}
const bnbNewLine = { ...countLine, vault: BNB_NEW, people: 2, peopleFromTeamGifts: 1, claims: 2 }
const baseNewLine = { chainId: 8453, chain: 'Base', vault: BASE_NEW, people: 1, peopleFromTeamGifts: 0, claims: 1, scannedTo: '62096830', latest: '62096836', complete: true }
const countReply = (over: Record<string, unknown> = {}) => ({ chains: [countLine, baseLine], people: 9, peopleFromTeamGifts: 9, teamWallets: 9, asOf: 1795609744890, ...over })

const claim = {
  giftId: '10',
  recipient: '0x485e816c1dcAaD55c8Fe2409177A8d3d9D517390',
  recipientIsTeam: false,
  sender: '0x69F1Cc47f7969dC8E2B0b1369059591A674FB15f',
  senderIsTeam: true,
  txHash: '0xa63ea1e7af72d2397801c1643dea1c01600bbf5b178eb560c4af5d4058d8f7d6',
  block: '130555974',
}
const reserve = {
  token: '0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A',
  symbol: 'AAPLB',
  decimals: 18,
  held: '2500000000000000000',
  owed: '1000000000000000000',
  covered: true,
}
const detailsLine = {
  chainId: 56,
  chain: 'BNB Chain',
  vault: BNB_FIRST,
  explorer: 'https://bscscan.com/tx/',
  claims: [claim],
  claimsTotal: 13,
  reserves: [reserve],
  reservesBlock: '135654917',
  reservesError: false,
}
const unreadLine = { ...detailsLine, chainId: 8453, chain: 'Base', vault: BASE_FIRST, explorer: 'https://basescan.org/tx/', claims: [], claimsTotal: 0, reserves: [], reservesBlock: '', reservesError: true }
const bnbNewDetails = { ...detailsLine, vault: BNB_NEW, claims: [], claimsTotal: 0, reserves: [] }
const baseNewDetails = { ...unreadLine, vault: BASE_NEW, reservesBlock: '62096830', reservesError: false }
const wallet = { address: '0x96E854aBDdc5C618ca843956d1303017b586aB75', role: 'founder and vault owner', chains: ['base', 'bnb'] }
const detailsReply = (over: Record<string, unknown> = {}) => ({ chains: [detailsLine, unreadLine], teamWallets: [wallet], asOf: 1795609760566, ...over })
const lineOf = (over: Record<string, unknown>) => detailsReply({ chains: [{ ...detailsLine, ...over }] })
const claimOf = (over: Record<string, unknown>) => lineOf({ claims: [{ ...claim, ...over }] })
const reserveOf = (over: Record<string, unknown>) => lineOf({ reserves: [{ ...reserve, ...over }] })

function without(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...value }
  delete copy[key]
  return copy
}

const error = { state: 'error' }

describe('readProofCountReply', () => {
  it('reads a good reply, a chain that is still counting included', () => {
    expect(readProofCountReply(countReply())).toEqual({
      state: 'ready',
      people: 9,
      peopleFromTeamGifts: 9,
      teamWallets: 9,
      asOf: 1795609744890,
      chains: [countLine, baseLine],
    })
  })

  it('reads an empty chain list and the top of the range', () => {
    expect(readProofCountReply(countReply({ chains: [], people: 0, peopleFromTeamGifts: 0 }))).toMatchObject({ state: 'ready', people: 0, chains: [] })
    expect(readProofCountReply(countReply({ people: 10_000_000 }))).toMatchObject({ state: 'ready', people: 10_000_000 })
  })

  it('reads two vaults on one chain', () => {
    // One person reached in two vaults is one person, so the total is below the lines added up.
    const reply = countReply({ chains: [countLine, bnbNewLine, baseLine, baseNewLine], people: 10, peopleFromTeamGifts: 9 })
    expect(readProofCountReply(reply)).toEqual({
      state: 'ready',
      people: 10,
      peopleFromTeamGifts: 9,
      teamWallets: 9,
      asOf: 1795609744890,
      chains: [countLine, bnbNewLine, baseLine, baseNewLine],
    })
  })

  it('refuses two lines for the same vault', () => {
    const twice = [countLine, { ...countLine, vault: countLine.vault.toLowerCase() }]
    expect(readProofCountReply(countReply({ chains: [countLine, bnbNewLine, countLine] }))).toEqual(error)
    expect(readProofCountReply(countReply({ chains: twice }))).toEqual(error)
    expect(readProofDetailsReply(detailsReply({ chains: [detailsLine, bnbNewDetails, detailsLine] }))).toEqual(error)
    expect(readProofDetailsReply(detailsReply({ chains: [detailsLine, { ...detailsLine, vault: detailsLine.vault.toLowerCase() }] }))).toEqual(error)
  })

  it('refuses a vault Moi does not list', () => {
    const stranger = `0x${'1'.repeat(40)}`
    expect(readProofCountReply(countReply({ chains: [{ ...countLine, vault: stranger }] }))).toEqual(error)
    expect(readProofDetailsReply(detailsReply({ chains: [{ ...detailsLine, vault: stranger }] }))).toEqual(error)
    // A real vault named under the other chain's id is not a vault Moi has there.
    expect(readProofCountReply(countReply({ chains: [{ ...countLine, vault: BASE_FIRST }] }))).toEqual(error)
    expect(readProofDetailsReply(detailsReply({ chains: [{ ...detailsLine, vault: BASE_NEW }] }))).toEqual(error)
  })

  it('refuses a team figure above people', () => {
    expect(readProofCountReply(countReply({ people: 9, peopleFromTeamGifts: 10 }))).toEqual(error)
    expect(readProofCountReply(countReply({ people: 0, peopleFromTeamGifts: 1 }))).toEqual(error)
    expect(readProofCountReply(countReply({ peopleFromTeamGifts: -1 }))).toEqual(error)
    expect(readProofCountReply(countReply({ peopleFromTeamGifts: 1.5 }))).toEqual(error)
    expect(readProofCountReply(countReply({ peopleFromTeamGifts: '9' }))).toEqual(error)
  })

  it('refuses a count with no team figure', () => {
    expect(readProofCountReply(without(countReply(), 'peopleFromTeamGifts'))).toEqual(error)
  })

  it.each([
    ['a bad address', countReply({ chains: [{ ...countLine, vault: '0x808EB6B3' }] })],
    ['an address with a stray character', countReply({ chains: [{ ...countLine, vault: `0x${'g'.repeat(40)}` }] })],
    ['a negative total', countReply({ people: -1 })],
    ['a negative zero total', countReply({ people: -0 })],
    ['a fractional total', countReply({ people: 9.5 })],
    ['a total over the range', countReply({ people: 10_000_001 })],
    ['a negative count on a chain', countReply({ chains: [{ ...countLine, people: -1 }] })],
    ['a fractional count on a chain', countReply({ chains: [{ ...countLine, claims: 13.5 }] })],
    ['more team-gift people than people', countReply({ chains: [{ ...countLine, peopleFromTeamGifts: 10 }] })],
    ['a block number that is not decimal text', countReply({ chains: [{ ...countLine, scannedTo: '0x1f' }] })],
    ['a block number that is a number', countReply({ chains: [{ ...countLine, latest: 135654926 }] })],
    ['complete that is not a boolean', countReply({ chains: [{ ...countLine, complete: 'yes' }] })],
    ['a reason that is not a word', countReply({ chains: [{ ...baseLine, reason: 'catching up!' }] })],
    ['a chain name with a control character', countReply({ chains: [{ ...countLine, chain: 'BNB\u0000Chain' }] })],
    ['the same chain and vault twice', countReply({ chains: [countLine, countLine] })],
    ['a missing chain field', countReply({ chains: [without(countLine, 'scannedTo')] })],
    ['a missing total', without(countReply(), 'people')],
    ['a missing chain list', without(countReply(), 'chains')],
    ['a chain list that is not a list', countReply({ chains: { length: 1 } })],
    ['a chain entry nested one level too deep', countReply({ chains: [[countLine]] })],
    ['the whole reply nested one level too deep', { count: countReply() }],
    ['a refusal', { kind: 'refused', code: 'server_error' }],
    ['null', null],
    ['undefined', undefined],
    ['a list', [countReply()]],
    ['a string', '9'],
  ])('reads %s as an error', (_name, reply) => {
    expect(readProofCountReply(reply)).toEqual(error)
  })
})

describe('readProofDetailsReply', () => {
  it('reads a good reply: openings, holdings, a chain whose holdings were not read, and the team', () => {
    const read = readProofDetailsReply(detailsReply())
    expect(read).toEqual({
      state: 'ready',
      chains: [detailsLine, unreadLine],
      teamWallets: [{ address: wallet.address, role: 'founder and vault owner', chains: ['Base', 'BNB Chain'] }],
      asOf: 1795609760566,
    })
  })

  it('reads two vaults on one chain', () => {
    const read = readProofDetailsReply(detailsReply({ chains: [detailsLine, bnbNewDetails, unreadLine, baseNewDetails] }))
    expect(read).toMatchObject({ state: 'ready' })
    expect(read.state === 'ready' ? read.chains.map((line) => `${line.chainId}:${line.vault}`) : []).toEqual([
      `56:${BNB_FIRST}`,
      `56:${BNB_NEW}`,
      `8453:${BASE_FIRST}`,
      `8453:${BASE_NEW}`,
    ])
  })

  it('reads a vault that is short as a real reading', () => {
    const read = readProofDetailsReply(reserveOf({ held: '1', owed: '2', covered: false }))
    expect(read).toMatchObject({ state: 'ready', chains: [{ reserves: [{ held: '1', owed: '2', covered: false }] }] })
  })

  it('reads a chain with no openings and no holdings', () => {
    expect(readProofDetailsReply(lineOf({ claims: [], claimsTotal: 0, reserves: [] }))).toMatchObject({ state: 'ready' })
  })

  it('reads 200 openings listed out of a larger total', () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ ...claim, giftId: String(i + 1) }))
    expect(readProofDetailsReply(lineOf({ claims: rows, claimsTotal: 5000 }))).toMatchObject({ state: 'ready' })
  })

  it.each([
    ['a bad recipient address', claimOf({ recipient: '0x485e816c1dcAaD55c8Fe2409177A8d3d9D51739' })],
    ['a bad sender address', claimOf({ sender: 'not an address' })],
    ['a bad token address', reserveOf({ token: `0x${'z'.repeat(40)}` })],
    ['a bad vault address', lineOf({ vault: `0x${'1'.repeat(41)}` })],
    ['a bad team address', detailsReply({ teamWallets: [{ ...wallet, address: '0x96E854' }] })],
    ['a hash one digit short', claimOf({ txHash: `0x${'a'.repeat(63)}` })],
    ['a hash with a stray character', claimOf({ txHash: `0x${'a'.repeat(63)}q` })],
    ['a hash with no 0x', claimOf({ txHash: 'a'.repeat(64) })],
    ['a negative opening count', lineOf({ claimsTotal: -1 })],
    ['a fractional opening count', lineOf({ claimsTotal: 13.5 })],
    ['more openings listed than the total', lineOf({ claimsTotal: 0 })],
    ['more than 200 openings listed', lineOf({ claims: Array.from({ length: 201 }, () => claim), claimsTotal: 500 })],
    ['a negative decimals', reserveOf({ decimals: -1 })],
    ['decimals past what a share count can show', reserveOf({ decimals: 37 })],
    ['a symbol with a control character', reserveOf({ symbol: 'AAPL\u0000' })],
    ['a symbol with a newline', reserveOf({ symbol: 'AA\nPL' })],
    ['a symbol with a direction override', reserveOf({ symbol: '‮LPAA' })],
    ['a blank symbol', reserveOf({ symbol: '   ' })],
    ['a symbol that is far too long', reserveOf({ symbol: 'A'.repeat(33) })],
    ['a role with a control character', detailsReply({ teamWallets: [{ ...wallet, role: 'owner\u0007' }] })],
    ['an amount that is negative', reserveOf({ held: '-5', covered: true })],
    ['an amount with a fraction', reserveOf({ held: '1.5' })],
    ['an amount that is a number', reserveOf({ held: 5 })],
    ['covered that says the opposite of the amounts', reserveOf({ held: '1', owed: '2', covered: true })],
    ['a block number that is not decimal text', lineOf({ reservesBlock: 'latest' })],
    ['holdings that were read with no block', lineOf({ reservesBlock: '' })],
    ['holdings that were not read but are listed', lineOf({ reservesError: true, reservesBlock: '' })],
    ['an explorer that is not https', lineOf({ explorer: 'javascript:alert(1)//' })],
    ['an explorer with no address', lineOf({ explorer: '' })],
    ['a team wallet on a chain Moi is not on', detailsReply({ teamWallets: [{ ...wallet, chains: ['solana'] }] })],
    ['a team wallet on no chain', detailsReply({ teamWallets: [{ ...wallet, chains: [] }] })],
    ['a team wallet named twice', detailsReply({ teamWallets: [wallet, { ...wallet, address: wallet.address.toLowerCase() }] })],
    ['an opening flag that is not a boolean', claimOf({ senderIsTeam: 'true' })],
    ['a missing opening field', lineOf({ claims: [without(claim, 'block')] })],
    ['a missing chain field', detailsReply({ chains: [without(detailsLine, 'reservesBlock')] })],
    ['a missing team list', without(detailsReply(), 'teamWallets')],
    ['a missing time', without(detailsReply(), 'asOf')],
    ['a chain list that is not a list', detailsReply({ chains: detailsLine })],
    ['a chain entry nested one level too deep', detailsReply({ chains: [{ chain: detailsLine }] })],
    ['the whole reply nested one level too deep', { details: detailsReply() }],
    ['a refusal', { kind: 'refused', code: 'server_error' }],
    ['null', null],
    ['undefined', undefined],
    ['a list', [detailsReply()]],
    ['a number', 9],
  ])('reads %s as an error', (_name, reply) => {
    expect(readProofDetailsReply(reply)).toEqual(error)
  })
})

describe('vaultName', () => {
  it('names each vault plainly', () => {
    expect(vaultName(56, BNB_FIRST)).toBe('BNB Chain, first vault')
    expect(vaultName(56, BNB_NEW)).toBe('BNB Chain, new vault')
    expect(vaultName(8453, BASE_FIRST)).toBe('Base, first vault')
    expect(vaultName(8453, BASE_NEW)).toBe('Base, new vault')
    expect(vaultName(56, `0x${'1'.repeat(40)}`)).toBe('A vault Moi does not list')
  })
})

describe('fetchProofPage', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
  const routes = (replies: Record<string, () => Response | Promise<Response>>) =>
    vi.fn<typeof fetch>(async (input) => {
      const reply = replies[String(input)]
      if (reply === undefined) throw new Error(`Unexpected request: ${String(input)}`)
      return reply()
    })

  it('asks both routes and reads each reply', async () => {
    const stub = routes({ '/api/proof': () => answer(countReply()), '/api/proof/details': () => answer(detailsReply()) })
    vi.stubGlobal('fetch', stub)
    const page = await fetchProofPage()
    expect(page.count).toMatchObject({ state: 'ready', people: 9 })
    expect(page.details).toMatchObject({ state: 'ready' })
    expect(stub.mock.calls.map((call) => String(call[0])).sort()).toEqual(['/api/proof', '/api/proof/details'])
  })

  it('asks both routes before either has answered', async () => {
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const stub = routes({
      '/api/proof': async () => {
        await held
        return answer(countReply())
      },
      '/api/proof/details': async () => {
        await held
        return answer(detailsReply())
      },
    })
    vi.stubGlobal('fetch', stub)
    const pending = fetchProofPage()
    expect(stub).toHaveBeenCalledTimes(2)
    release()
    await expect(pending).resolves.toMatchObject({ count: { state: 'ready' }, details: { state: 'ready' } })
  })

  it('keeps the count when only the details fail', async () => {
    vi.stubGlobal('fetch', routes({ '/api/proof': () => answer(countReply()), '/api/proof/details': () => answer({ kind: 'refused', code: 'server_error' }, 500) }))
    const page = await fetchProofPage()
    expect(page.count).toMatchObject({ state: 'ready', people: 9 })
    expect(page.details).toEqual(error)
  })

  it('keeps the details when only the count fails', async () => {
    vi.stubGlobal('fetch', routes({ '/api/proof': () => answer({ kind: 'refused', code: 'server_error' }, 500), '/api/proof/details': () => answer(detailsReply()) }))
    const page = await fetchProofPage()
    expect(page.count).toEqual(error)
    expect(page.details).toMatchObject({ state: 'ready' })
  })

  it('reads a good-looking body behind an error status as an error', async () => {
    vi.stubGlobal('fetch', routes({ '/api/proof': () => answer(countReply(), 503), '/api/proof/details': () => answer(detailsReply(), 503) }))
    await expect(fetchProofPage()).resolves.toEqual({ count: error, details: error })
  })

  it('reads a body that is not JSON, and a failed request, as errors', async () => {
    vi.stubGlobal('fetch', routes({ '/api/proof': () => new Response('<html>', { status: 200 }), '/api/proof/details': () => Promise.reject(new TypeError('Failed to fetch')) }))
    await expect(fetchProofPage()).resolves.toEqual({ count: error, details: error })
  })
})
