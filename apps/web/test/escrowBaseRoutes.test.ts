// Not covered here: the handlers themselves (the escrow gate, decline and wallet challenge have their suites in
// chains/escrow/core, the purchase routes theirs in escrowBase.test.ts), the first vault's server, the keepers' own
// work, and Next.js itself. This file proves only which handler each Base route hands a request to, and in what order
// the keeper route runs its three parts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { currentVault } from '@moi/escrow/registry'

const state = vi.hoisted(() => ({
  calls: [] as Array<Readonly<{ handler: string; deps: unknown; body: unknown; meta: unknown }>>,
  order: [] as string[],
  escrowBuilds: 0,
  escrowDeps: null as unknown,
  oldDeps: { gate: 'first vault gate', decline: 'first vault decline', challenge: 'first vault challenge', keeper: 'first vault keeper', chains: [84532, 8453] },
  oldFails: false,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/server/escrow/frame.ts', () => import('../src/server/escrow/frame.ts'))
vi.mock('@/server/http.ts', () => import('../src/server/http.ts'))
vi.mock('@/server/keeperHealth.ts', () => import('../src/server/keeperHealth.ts'))
vi.mock('@/server/escrow/purchaseAlarm.ts', () => import('../src/server/escrow/purchaseAlarm.ts'))
vi.mock('@/server/escrow/baseDeps.ts', async () => ({
  bodyNamesVault: (await import('../src/server/escrow/baseDeps.ts')).bodyNamesVault,
  baseEscrowDeps: async () => {
    state.escrowBuilds += 1
    return state.escrowDeps
  },
}))
vi.mock('@/server/route.ts', () => ({
  postRoute: async (request: Request, handle: (deps: unknown, body: unknown, meta: unknown) => Promise<unknown>) => {
    state.order.push('postRoute')
    return Response.json(await handle(state.oldDeps, await request.json(), { headers: new Headers(), clientIp: '198.51.100.4' }))
  },
}))
vi.mock('@/server/deps.ts', () => ({
  serverDeps: async () => {
    state.order.push('serverDeps')
    if (state.oldFails) throw new TypeError('The start-up check failed.')
    return state.oldDeps
  },
}))

function handler(name: string) {
  return async (deps: unknown, body: unknown, meta: unknown) => {
    state.calls.push({ handler: name, deps, body, meta })
    return { kind: 'handled', by: name }
  }
}

vi.mock('@moi/base/gate', async (importOriginal) => ({ ...(await importOriginal<object>()), handleClaimRequest: handler('first vault claim') }))
vi.mock('@moi/base/decline', async (importOriginal) => ({ ...(await importOriginal<object>()), handleDeclineRequest: handler('first vault decline') }))
vi.mock('@moi/base/walletChallenge', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  handleWalletChallengeRequest: handler('first vault challenge'),
}))
vi.mock('@moi/escrow/gate', async (importOriginal) => ({ ...(await importOriginal<object>()), handleClaimRequest: handler('escrow claim') }))
vi.mock('@moi/escrow/decline', async (importOriginal) => ({ ...(await importOriginal<object>()), handleDeclineRequest: handler('escrow decline') }))
vi.mock('@moi/escrow/walletChallenge', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  handleWalletChallengeRequest: handler('escrow challenge'),
}))
vi.mock('@moi/base/keeper', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runKeeper: async (deps: unknown, options: { chainId: number }) => {
    state.order.push(`runKeeper ${options.chainId}`)
    return { ran: true, deps, chainId: options.chainId }
  },
}))
vi.mock('@moi/base/escrow/keeper', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runBaseEscrowKeeper: async (deps: { client: unknown }) => {
    state.order.push('runBaseEscrowKeeper')
    return { ran: true, client: deps.client }
  },
}))
vi.mock('@/server/escrow/baseAlarm.ts', () => ({
  runBaseAlarm: async (deps: { signatureLog: unknown }) => {
    state.order.push('runBaseAlarm')
    return { kind: 'up_to_date', nextBlock: 5n, log: deps.signatureLog }
  },
}))

const claimRoute = await import('../src/app/api/base/claim/route.ts')
const declineRoute = await import('../src/app/api/base/decline/route.ts')
const challengeRoute = await import('../src/app/api/base/wallet-challenge/route.ts')
const keeperRoute = await import('../src/app/api/base/keeper/route.ts')

const BASE_VAULT = currentVault(8453)?.address ?? ''
// A store with no alarm raised, which is all the claim route reads before its handler.
const ESCROW_DEPS = {
  gate: 'version 3 gate',
  decline: 'version 3 decline',
  challenge: 'version 3 challenge',
  client: 'base client',
  relayerDeps: 'base relayer',
  store: { redis: { get: async () => null }, prefix: 'moi:test:' },
  adapter: { chainId: 8453, vault: BASE_VAULT },
  signatureLog: 'signature log',
  log: () => undefined,
}

const post = (route: string, body: unknown) =>
  new Request(`https://moigift.site/api/base/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

beforeEach(() => {
  state.calls.length = 0
  state.order.length = 0
  state.escrowBuilds = 0
  state.escrowDeps = ESCROW_DEPS
  state.oldFails = false
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const claimBody = { chainId: 8453, giftId: '1', recipient: BASE_VAULT, keySignature: `0x${'1'.repeat(130)}`, identityToken: 'token', declarationHash: `0x${'2'.repeat(64)}`, path: 'relayer' }
const declineBody = { chainId: 8453, giftId: '1', keySignature: `0x${'1'.repeat(130)}` }
const challengeBody = { chainId: 8453, giftId: '1', wallet: BASE_VAULT, identityToken: 'token' }

describe('Base claim, decline and wallet challenge routes', () => {
  it('a claim body with a vault goes to the new gate', async () => {
    const body = { ...claimBody, vault: BASE_VAULT }
    const response = await claimRoute.POST(post('claim', body))
    expect(await response.json()).toEqual({ kind: 'handled', by: 'escrow claim' })
    expect(state.calls).toHaveLength(1)
    expect(state.calls[0]).toMatchObject({ handler: 'escrow claim', deps: 'version 3 gate', body })
    expect(state.calls[0]?.meta).toMatchObject({ clientIp: '' })
    expect(state.order).toEqual([])
    expect(claimRoute.maxDuration).toBe(180)

    // While the version 3 deps cannot be built, such a body is refused; it never falls back to the first vault.
    state.calls.length = 0
    state.escrowDeps = null
    const unbuilt = await claimRoute.POST(post('claim', body))
    expect(unbuilt.status).toBe(503)
    expect(await unbuilt.json()).toEqual({ kind: 'refused', code: 'unavailable' })
    expect(state.calls).toEqual([])
    expect(state.order).toEqual([])
  })

  it("a claim body without a vault goes to today's handler unchanged", async () => {
    const response = await claimRoute.POST(post('claim', claimBody))
    expect(await response.json()).toEqual({ kind: 'handled', by: 'first vault claim' })
    expect(state.calls).toEqual([{ handler: 'first vault claim', deps: 'first vault gate', body: claimBody, meta: { headers: new Headers(), clientIp: '198.51.100.4' } }])
    expect(state.escrowBuilds).toBe(0)
    // A body that is not a JSON object naming a vault is the first vault's to refuse, as it always was.
    for (const odd of [[{ vault: BASE_VAULT }], 'vault', { inner: { vault: BASE_VAULT } }]) {
      state.calls.length = 0
      await claimRoute.POST(post('claim', odd))
      expect(state.calls.map((call) => call.handler), JSON.stringify(odd)).toEqual(['first vault claim'])
    }
    expect(state.escrowBuilds).toBe(0)
  })

  it('a decline body with a vault goes to the new handler', async () => {
    const body = { ...declineBody, vault: BASE_VAULT }
    const response = await declineRoute.POST(post('decline', body))
    expect(await response.json()).toEqual({ kind: 'handled', by: 'escrow decline' })
    expect(state.calls).toEqual([{ handler: 'escrow decline', deps: 'version 3 decline', body, meta: { clientIp: '' } }])
    expect(state.order).toEqual([])
    expect(declineRoute.maxDuration).toBe(180)
  })

  it("a decline body without a vault goes to today's handler unchanged", async () => {
    const response = await declineRoute.POST(post('decline', declineBody))
    expect(await response.json()).toEqual({ kind: 'handled', by: 'first vault decline' })
    expect(state.calls).toEqual([{ handler: 'first vault decline', deps: 'first vault decline', body: declineBody, meta: { clientIp: '198.51.100.4' } }])
    expect(state.escrowBuilds).toBe(0)
  })

  it('a wallet-challenge body with a vault goes to the new handler', async () => {
    const body = { ...challengeBody, vault: BASE_VAULT }
    const response = await challengeRoute.POST(post('wallet-challenge', body))
    expect(await response.json()).toEqual({ kind: 'handled', by: 'escrow challenge' })
    expect(state.calls).toHaveLength(1)
    expect(state.calls[0]).toMatchObject({ handler: 'escrow challenge', deps: 'version 3 challenge', body })
    expect(state.order).toEqual([])
  })

  it("a wallet-challenge body without a vault goes to today's handler unchanged", async () => {
    const response = await challengeRoute.POST(post('wallet-challenge', challengeBody))
    expect(await response.json()).toEqual({ kind: 'handled', by: 'first vault challenge' })
    expect(state.calls).toEqual([{ handler: 'first vault challenge', deps: 'first vault challenge', body: challengeBody, meta: { headers: new Headers(), clientIp: '198.51.100.4' } }])
    expect(state.escrowBuilds).toBe(0)
  })
})

describe('Base keeper route', () => {
  const secret = 'k'.repeat(32)
  const cron = () => new Request('https://moigift.site/api/base/keeper', { headers: { authorization: `Bearer ${secret}` } })

  it('the keeper route runs both keepers and the alarm', async () => {
    vi.stubEnv('CRON_SECRET', secret)
    expect(keeperRoute.maxDuration).toBe(300)

    const anyone = await keeperRoute.GET(new Request('https://moigift.site/api/base/keeper'))
    expect(anyone.status).toBe(401)
    expect(state.order).toEqual([])
    expect(state.escrowBuilds).toBe(0)

    const ran = await keeperRoute.GET(cron())
    expect(ran.status).toBe(200)
    expect(state.order).toEqual(['serverDeps', 'runKeeper 84532', 'runKeeper 8453', 'runBaseEscrowKeeper', 'runBaseAlarm'])
    expect(await ran.json()).toEqual({
      kind: 'keeper',
      runs: [
        { chainId: 84532, run: { ran: true, deps: 'first vault keeper', chainId: 84532 } },
        { chainId: 8453, run: { ran: true, deps: 'first vault keeper', chainId: 8453 } },
      ],
      escrowKeeper: { ran: true, client: 'base client' },
      purchaseAlarm: { kind: 'up_to_date', nextBlock: '5', log: 'signature log' },
      failed: [],
    })

    // A version 3 start-up problem never stops the first vaults' refunds, and the reverse.
    state.order.length = 0
    state.escrowDeps = null
    const noEscrow = await keeperRoute.GET(cron())
    expect(noEscrow.status).toBe(500)
    expect(state.order).toEqual(['serverDeps', 'runKeeper 84532', 'runKeeper 8453'])
    expect(await noEscrow.json()).toMatchObject({ escrowKeeper: null, purchaseAlarm: null, failed: ['escrow_keeper', 'purchase_alarm'] })

    state.order.length = 0
    state.escrowDeps = ESCROW_DEPS
    state.oldFails = true
    const noOld = await keeperRoute.GET(cron())
    expect(noOld.status).toBe(500)
    expect(state.order).toEqual(['serverDeps', 'runBaseEscrowKeeper', 'runBaseAlarm'])
    expect(await noOld.json()).toMatchObject({ runs: [], failed: ['keeper'] })
  })
})
