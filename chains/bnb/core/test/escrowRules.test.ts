// Not covered here: Binance's real compliance and pause contracts and a real node's error replies. A fake EIP-1193
// node answers the bStock getters, the rule contracts and the vault by decoding each call against their ABIs, and
// replies to a revert the way geth does (code 3, or -32000 with "execution reverted"); a separate live run, not
// part of this suite, runs these reads against BNB Chain itself.
import { readFileSync } from 'node:fs'
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  getAddress,
  hexToBytes,
  HttpRequestError,
  keccak256,
  numberToHex,
  parseAbi,
  toFunctionSelector,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { bsc } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { loadBnbEscrowRecord } from '@moi/escrow/records'
import { currentVault } from '@moi/escrow/registry'
import { bStockGiftVaultAbi } from '../src/escrow/abi.ts'
import { atBlock, isRevert, REFUSED_BY_NAME, refusesRecipient, RULE_READ_GAS, ruleContract, tokenRulesAllow } from '../src/escrow/rules.ts'

const VAULT = currentVault(56)?.address as Address
const BLOCK = 136_556_660n
const TOKEN = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const DELISTED = getAddress(loadBnbEscrowRecord().tokens[8] as string)
const COMPLIANCE = getAddress('0x53dba7aabde774787a1f57236b235567da8e14f4')
const PAUSE = getAddress('0x9fc74be63f3589485b2423984a7a0557e0cf700a')
const RECIPIENT = getAddress('0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc')
const SENDER = getAddress('0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266')
const SMART_WALLET = getAddress('0x4d2ce1a2b3c4d5e6f708192a3b4c5d6e7f809a1b')
const STOCK_CODE: Hex = '0x6080604052600a600c565b005b'
const RULE_CODE: Hex = '0x60806040'

const tokenAbi = parseAbi(['function compliance() view returns (address)', 'function pauseManager() view returns (address)'])
const complianceAbi = parseAbi(['function checkIsCompliant(address token, address user) view'])
const pauseAbi = parseAbi(['function isTokenPaused(address token) view returns (bool)'])

const REVERT = { code: 3, message: 'execution reverted', data: '0x' }
const encodeResult = encodeFunctionResult as (p: { abi: Abi; functionName: string; result?: unknown }) => Hex

type Call = { to: Address; fn: string; args: readonly unknown[]; data: Hex; from?: Address; gas?: bigint; block: string }

/** A BNB Chain whose token, rule contracts and vault answer from `world`; every call and code read is recorded. */
function chainOf(more: Partial<World> = {}) {
  const world: World = {
    blocked: new Set(),
    paused: false,
    compliance: COMPLIANCE,
    pause: PAUSE,
    listed: [TOKEN],
    owed: new Map(),
    code: new Map<string, Hex>([
      [TOKEN, STOCK_CODE],
      [COMPLIANCE, RULE_CODE],
      [PAUSE, RULE_CODE],
      [VAULT, RULE_CODE],
      [SMART_WALLET, RULE_CODE],
    ]),
    ...more,
  }
  const calls: Call[] = []
  const codeReads: string[] = []
  const contracts: Record<string, { abi: Abi; answer: (fn: string, args: readonly unknown[]) => unknown }> = {
    [TOKEN]: { abi: tokenAbi, answer: (fn) => world.getter?.(fn) ?? (fn === 'compliance' ? world.compliance : world.pause) },
    [DELISTED]: { abi: tokenAbi, answer: (fn) => (fn === 'compliance' ? world.delistedCompliance ?? COMPLIANCE : PAUSE) },
    [COMPLIANCE]: {
      abi: complianceAbi,
      answer: (_, [, user]) => {
        if (world.blocked.has(getAddress(user as string))) throw REVERT
        return undefined
      },
    },
    [PAUSE]: { abi: pauseAbi, answer: () => world.paused },
    [VAULT]: {
      abi: bStockGiftVaultAbi as Abi,
      answer: (fn, [token]) => {
        if (fn === 'stockCodehash') return keccak256(STOCK_CODE)
        if (fn === 'listedTokens') return world.listed
        if (fn === 'liabilities') return world.owed.get(getAddress(token as string)) ?? 0n
        throw new Error(`unexpected vault call ${fn}`)
      },
    },
  }
  const transport = custom(
    {
      async request({ method, params }: { method: string; params?: unknown }) {
        if (world.down === method) throw new Error('node is down')
        if (method === 'eth_getCode') {
          const [address, tag] = params as [string, string]
          codeReads.push(`${getAddress(address)}@${tag}`)
          return world.code.get(getAddress(address)) ?? '0x'
        }
        if (method !== 'eth_call') throw new Error(`unexpected ${method}`)
        const [tx, tag] = params as [{ to: string; data: Hex; from?: string; gas?: Hex }, string]
        const to = getAddress(tx.to)
        if (world.rawAnswer !== undefined) {
          const raw = world.rawAnswer(to, tx.data)
          if (raw !== undefined) return raw
        }
        const contract = contracts[to]
        // A call to an address with no code succeeds and returns nothing, as on chain.
        if (contract === undefined || !world.code.has(to)) return '0x'
        const { functionName, args = [] } = decodeFunctionData({ abi: contract.abi, data: tx.data })
        calls.push({
          to,
          fn: functionName,
          args,
          data: tx.data,
          ...(tx.from === undefined ? {} : { from: getAddress(tx.from) }),
          ...(tx.gas === undefined ? {} : { gas: BigInt(tx.gas) }),
          block: tag,
        })
        return encodeResult({ abi: contract.abi, functionName, result: contract.answer(functionName, args) })
      },
    },
    { retryCount: 0 },
  )
  return { client: createPublicClient({ chain: bsc, transport }) as PublicClient, world, calls, codeReads }
}

type World = {
  blocked: Set<Address>
  paused: unknown
  compliance: Address
  pause: Address
  listed: Address[]
  owed: Map<Address, bigint>
  code: Map<string, Hex>
  delistedCompliance?: Address
  getter?: (fn: string) => unknown
  rawAnswer?: (to: Address, data: Hex) => Hex | undefined
  down?: string
}

const rules = { token: TOKEN, recipient: RECIPIENT, sender: SENDER }
const intrinsic = (data: Hex) => hexToBytes(data).reduce((sum, byte) => sum + (byte === 0 ? 4n : 16n), 21_000n)

describe('tokenRulesAllow (V3-C48), read as the vault reads it', () => {
  it('allows a payout when the vault, the recipient and the sender pass compliance and the token is not paused', async () => {
    const chain = chainOf()
    expect(await tokenRulesAllow(chain.client, VAULT, rules, BLOCK)).toBe(true)
    const checked = chain.calls.filter((c) => c.fn === 'checkIsCompliant').map((c) => c.args[1])
    expect(checked.sort()).toEqual([VAULT, RECIPIENT, SENDER].sort())
    expect(chain.calls.map((c) => c.fn).sort()).toEqual(['checkIsCompliant', 'checkIsCompliant', 'checkIsCompliant', 'compliance', 'isTokenPaused', 'pauseManager'])
  })

  it('makes every rule read from the vault, at the pinned block, with exactly RULE_READ_GAS left for the call', async () => {
    const chain = chainOf()
    await tokenRulesAllow(chain.client, VAULT, rules, BLOCK)
    expect(chain.calls).toHaveLength(6)
    for (const call of chain.calls) {
      expect(call.from).toBe(VAULT)
      expect(call.block).toBe(numberToHex(BLOCK))
      expect(call.gas).toBe(RULE_READ_GAS + intrinsic(call.data))
    }
    expect(chain.codeReads.sort()).toEqual([`${COMPLIANCE}@${numberToHex(BLOCK)}`, `${PAUSE}@${numberToHex(BLOCK)}`].sort())
  })

  it('refuses when the compliance contract blocks the recipient, the sender or the vault', async () => {
    for (const who of [RECIPIENT, SENDER, VAULT]) {
      const chain = chainOf({ blocked: new Set([who]) })
      expect(await tokenRulesAllow(chain.client, VAULT, rules, BLOCK)).toBe(false)
    }
  })

  it('refuses a paused token, and reads any answer but the exact word for false as paused', async () => {
    expect(await tokenRulesAllow(chainOf({ paused: true }).client, VAULT, rules, BLOCK)).toBe(false)
    const isPaused = toFunctionSelector('isTokenPaused(address)')
    for (const odd of ['0x', `0x${'00'.repeat(64)}`, `0x${'00'.repeat(31)}02`]) {
      const chain = chainOf({ rawAnswer: (to, data) => (to === PAUSE && data.startsWith(isPaused) ? (odd as Hex) : undefined) })
      expect([odd, await tokenRulesAllow(chain.client, VAULT, rules, BLOCK)]).toEqual([odd, false])
    }
  })

  it('refuses when a getter reverts, answers zero or dirty bits, or names an address with no code', async () => {
    const compliance = toFunctionSelector('compliance()')
    const dirty = `0x${'01'.repeat(12)}${COMPLIANCE.slice(2).toLowerCase()}` as Hex
    const cases: Partial<World>[] = [
      { getter: (fn) => (fn === 'compliance' ? (() => { throw REVERT })() : undefined) },
      { getter: (fn) => (fn === 'pauseManager' ? '0x0000000000000000000000000000000000000000' : undefined) },
      { rawAnswer: (to, data) => (to === TOKEN && data.startsWith(compliance) ? dirty : undefined) },
      { code: new Map<string, Hex>([[TOKEN, STOCK_CODE], [PAUSE, RULE_CODE]]) },
      { code: new Map<string, Hex>([[TOKEN, STOCK_CODE], [COMPLIANCE, RULE_CODE]]) },
    ]
    for (const [index, world] of cases.entries()) {
      expect([index, await tokenRulesAllow(chainOf(world).client, VAULT, rules, BLOCK)]).toEqual([index, false])
    }
  })

  it('throws instead of answering when the node fails, a read runs out of gas, or an HTTP error mentions a revert', async () => {
    await expect(tokenRulesAllow(chainOf({ down: 'eth_call' }).client, VAULT, rules, BLOCK)).rejects.toThrow()
    await expect(tokenRulesAllow(chainOf({ down: 'eth_getCode' }).client, VAULT, rules, BLOCK)).rejects.toThrow()
    const outOfGas = chainOf()
    outOfGas.world.rawAnswer = (to) => {
      if (to === COMPLIANCE) throw { code: -32000, message: 'out of gas' }
      return undefined
    }
    await expect(tokenRulesAllow(outOfGas.client, VAULT, rules, BLOCK)).rejects.toThrow()
    const http = chainOf()
    http.world.rawAnswer = (to) => {
      if (to === COMPLIANCE) throw new HttpRequestError({ url: 'https://node.example', status: 502, details: 'execution reverted' })
      return undefined
    }
    await expect(tokenRulesAllow(http.client, VAULT, rules, BLOCK)).rejects.toThrow()
  })

  it('reads a revert with no data, which geth sends as -32000, as the chain saying no', async () => {
    const chain = chainOf()
    chain.world.rawAnswer = (to) => {
      if (to === COMPLIANCE) throw { code: -32000, message: 'execution reverted' }
      return undefined
    }
    expect(await tokenRulesAllow(chain.client, VAULT, rules, BLOCK)).toBe(false)
  })

  it('reads the rule contracts again on every call, so a changed policy is seen at once', async () => {
    const chain = chainOf()
    expect(await tokenRulesAllow(chain.client, VAULT, rules, BLOCK)).toBe(true)
    chain.world.blocked.add(RECIPIENT)
    expect(await tokenRulesAllow(chain.client, VAULT, rules, BLOCK)).toBe(false)
    expect(chain.calls.filter((c) => c.fn === 'compliance')).toHaveLength(2)
  })

  it('refuses a malformed address before any request', async () => {
    const chain = chainOf()
    for (const bad of [{ ...rules, token: '0x1234' }, { ...rules, recipient: 'nobody' }, { ...rules, sender: SENDER.toLowerCase().replace('f39', 'F39') }]) {
      await expect(tokenRulesAllow(chain.client, VAULT, bad, BLOCK)).rejects.toThrow(TypeError)
    }
    expect(chain.calls.length + chain.codeReads.length).toBe(0)
  })
})

describe('refusesRecipient (V3-C24 as the vault does it)', () => {
  it('refuses BSC-USD, the trading contract and Permit2 without a request', async () => {
    const chain = chainOf()
    for (const named of REFUSED_BY_NAME) expect(await refusesRecipient(chain.client, VAULT, named, BLOCK)).toBe(true)
    expect(chain.calls.length + chain.codeReads.length).toBe(0)
  })

  it('passes a plain wallet after one code read, and an EIP-7702 account or a smart wallet nobody names', async () => {
    const chain = chainOf()
    expect(await refusesRecipient(chain.client, VAULT, RECIPIENT, BLOCK)).toBe(false)
    expect([chain.calls.length, chain.codeReads]).toEqual([0, [`${RECIPIENT}@${numberToHex(BLOCK)}`]])
    const delegated = `0xef0100${'63c0c19a282a1b52b07dd5a65b58948a07dae32b'}` as Hex
    chain.world.code.set(SENDER, delegated)
    expect(await refusesRecipient(chain.client, VAULT, SENDER, BLOCK)).toBe(false)
    expect(await refusesRecipient(chain.client, VAULT, SMART_WALLET, BLOCK)).toBe(false)
  })

  it('refuses a bStock by the vault stock test: the pinned code hash and a compliance contract with code', async () => {
    expect(await refusesRecipient(chainOf().client, VAULT, TOKEN, BLOCK)).toBe(true)
    const noRules = chainOf({ listed: [], getter: (fn) => (fn === 'compliance' ? '0x0000000000000000000000000000000000000000' : undefined) })
    expect(await refusesRecipient(noRules.client, VAULT, TOKEN, BLOCK)).toBe(false)
  })

  it('refuses the compliance and pause contracts a listed token names', async () => {
    for (const rule of [COMPLIANCE, PAUSE]) expect(await refusesRecipient(chainOf().client, VAULT, rule, BLOCK)).toBe(true)
  })

  it('refuses a rule contract an owed but delisted token names, and not once nothing is owed in it', async () => {
    const owedOnly = chainOf({ listed: [], delistedCompliance: SMART_WALLET, owed: new Map([[DELISTED, 5n]]) })
    owedOnly.world.code.set(DELISTED, STOCK_CODE)
    expect(await refusesRecipient(owedOnly.client, VAULT, SMART_WALLET, BLOCK)).toBe(true)
    owedOnly.world.owed.set(DELISTED, 0n)
    expect(await refusesRecipient(owedOnly.client, VAULT, SMART_WALLET, BLOCK)).toBe(false)
  })

  it('reads everything at the pinned block and throws when a read fails', async () => {
    const chain = chainOf()
    await refusesRecipient(chain.client, VAULT, COMPLIANCE, BLOCK)
    expect(chain.calls.every((c) => c.block === numberToHex(BLOCK))).toBe(true)
    await expect(refusesRecipient(chainOf({ down: 'eth_getCode' }).client, VAULT, SMART_WALLET, BLOCK)).rejects.toThrow()
    await expect(refusesRecipient(chainOf({ down: 'eth_call' }).client, VAULT, SMART_WALLET, BLOCK)).rejects.toThrow()
  })
})

describe('the vault constants these reads copy', () => {
  const source = readFileSync(new URL('../../contracts/src/BStockGiftVault.sol', import.meta.url), 'utf8')
  const constant = (name: string) => new RegExp(`${name} = (0x[0-9a-fA-F]{40}|[0-9_]+);`).exec(source)?.[1]

  it('refuses by name exactly BStockGiftVault USDT, TRADER and PERMIT2, and reads under its RULE_READ_GAS', () => {
    expect(REFUSED_BY_NAME).toEqual(['USDT', 'TRADER', 'PERMIT2'].map((name) => getAddress(constant(name) as string)))
    expect(RULE_READ_GAS).toBe(BigInt((constant('RULE_READ_GAS') as string).replaceAll('_', '')))
  })

  it('pins readContract to one block through atBlock, and ruleContract checks the named code', async () => {
    const chain = chainOf()
    expect(await ruleContract(chain.client, VAULT, TOKEN, 'compliance', BLOCK)).toBe(COMPLIANCE)
    chain.world.code.delete(COMPLIANCE)
    expect(await ruleContract(chain.client, VAULT, TOKEN, 'compliance', BLOCK)).toBeNull()
    const pinned = atBlock(chain.client, 7n)
    await pinned.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'pauseManager' })
    expect(chain.calls.at(-1)?.block).toBe(numberToHex(7n))
  })

  it('takes only a node revert for a revert', () => {
    expect(isRevert(new Error('execution reverted'))).toBe(false)
    expect(isRevert(undefined)).toBe(false)
  })
})
