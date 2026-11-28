// Gift links in both shapes: built, read back, and refused when they name anything but Moi's own vault or carry the
// key anywhere but the fragment. Not covered here: the pages and routes that will use these, and the very first
// BNB links of the form /g/<gift id>, which this module does not read.
import { getAddress, maxUint256, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { claimKeyFragment, giftLink, giftPath, parseClaimKeyFragment, parseGiftLink, parseGiftPath } from '../src/link.ts'
import { currentVault, vaultsOn } from '../src/registry.ts'

const origin = 'https://moigift.site'
const key = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318' as Hex
const fragment = Buffer.from(key.slice(2), 'hex').toString('base64url')
const baseV3 = currentVault(8453)
const bnbV3 = currentVault(56)
const baseOld = vaultsOn(8453).find((vault) => vault.generation === 'v2-base')
const bnbOld = vaultsOn(56).find((vault) => vault.generation === 'v1-bnb')
if (!baseV3 || !bnbV3 || !baseOld || !bnbOld) throw new Error('the registry is missing a vault these tests need')
const baseSepolia = vaultsOn(84532)[0]

function flipOneLetter(address: string): string {
  const at = address.slice(2).search(/[a-fA-F]/) + 2
  const letter = address.charAt(at)
  const flipped = letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()
  return `${address.slice(0, at)}${flipped}${address.slice(at + 1)}`
}

describe('version 3 links name their vault', () => {
  it('builds /g/<chain>/<vault>/<id>#<key> for each chain, the key only in the fragment', () => {
    expect(giftPath(8453, baseV3.address, 42n)).toBe(`/g/base/${baseV3.address}/42`)
    expect(giftPath(56, bnbV3.address, 7n)).toBe(`/g/bnb/${bnbV3.address}/7`)
    const link = giftLink(origin, 8453, baseV3.address, 42n, key)
    expect(link).toBe(`${origin}/g/base/0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265/42#${fragment}`)
    expect(link.indexOf(fragment)).toBe(link.indexOf('#') + 1)
    expect(new URL(link).pathname + new URL(link).search).not.toContain(fragment)
  })

  it('round-trips on both chains, returning the registry record itself', () => {
    for (const [vault, giftId] of [
      [baseV3, 42n],
      [bnbV3, 1n],
      [bnbV3, maxUint256],
    ] as const) {
      const link = giftLink(origin, vault.chainId, vault.address, giftId, key)
      const read = parseGiftLink(link)
      expect(read?.vault).toBe(vault)
      expect(read?.giftId).toBe(giftId)
      expect(read?.claimKey).toBe(key)
      expect(giftLink(origin, read?.vault.chainId ?? 0, read?.vault.address ?? '', read?.giftId ?? 0n, read?.claimKey ?? key)).toBe(link)
    }
  })

  it('reads a lowercase vault address as the same vault, and builds it back checksummed', () => {
    const read = parseGiftPath(`/g/base/${baseV3.address.toLowerCase()}/42`)
    expect(read?.vault).toBe(baseV3)
    expect(giftPath(8453, baseV3.address.toLowerCase(), 42n)).toBe(`/g/base/${baseV3.address}/42`)
  })

  it('reads a path on this site as well as a whole URL', () => {
    expect(parseGiftLink(`/g/bnb/${bnbV3.address}/7#${fragment}`)?.vault).toBe(bnbV3)
    expect(parseGiftLink(`http://localhost:3000/g/bnb/${bnbV3.address}/7#${fragment}`)?.giftId).toBe(7n)
  })
})

describe('links made before version 3 keep meaning the old vaults', () => {
  it('reads /g/base/<id> as the old Base vault and /g/bnb/<id> as the old BNB vault', () => {
    expect(parseGiftPath('/g/base/42')).toEqual({ vault: baseOld, giftId: 42n })
    expect(parseGiftPath('/g/base/42')?.vault.generation).toBe('v2-base')
    expect(parseGiftPath('/g/bnb/16')?.vault).toBe(bnbOld)
    expect(parseGiftPath('/g/bnb/16')?.vault.address).toBe('0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C')
  })

  it('round-trips the old shape on both chains', () => {
    for (const vault of [baseOld, bnbOld]) {
      const link = giftLink(origin, vault.chainId, vault.address, 9n, key)
      expect(link).toBe(`${origin}/g/${vault.chainId === 56 ? 'bnb' : 'base'}/9#${fragment}`)
      const read = parseGiftLink(link)
      expect(read?.vault).toBe(vault)
      expect(read?.giftId).toBe(9n)
      expect(read?.claimKey).toBe(key)
    }
  })

  it('reads the hex keys the first BNB links carried, and only for that vault', () => {
    for (const hex of [key.slice(2), key, `0X${key.slice(2).toUpperCase()}`]) {
      expect(parseGiftLink(`${origin}/g/bnb/16#${hex}`)?.claimKey).toBe(key)
      expect(parseClaimKeyFragment(hex, 'v1-bnb')).toBe(key)
      expect(parseGiftLink(`${origin}/g/base/16#${hex}`)).toBeNull()
      expect(parseGiftLink(`${origin}/g/bnb/${bnbV3.address}/16#${hex}`)).toBeNull()
      expect(parseClaimKeyFragment(hex, 'v3')).toBeNull()
    }
  })

  it('gives an old gift one spelling: its vault address never appears in a link', () => {
    expect(parseGiftPath(`/g/base/${baseOld.address}/42`)).toBeNull()
    expect(parseGiftPath(`/g/bnb/${bnbOld.address}/16`)).toBeNull()
  })
})

describe('links to anything but Moi\'s own vaults are refused', () => {
  it('refuses an unknown vault, a wrong checksum, and a vault on the other chain', () => {
    // The v3 Base approver: a real Moi address, but not a vault.
    expect(parseGiftPath('/g/base/0x00C6131dFbC2329164A8253953C785f491E411B9/1')).toBeNull()
    expect(parseGiftPath('/g/base/0x0000000000000000000000000000000000000000/1')).toBeNull()
    expect(parseGiftPath(`/g/base/${flipOneLetter(baseV3.address)}/1`)).toBeNull()
    expect(parseGiftPath(`/g/bnb/${baseV3.address}/1`)).toBeNull()
    expect(parseGiftPath(`/g/base/${bnbV3.address}/1`)).toBeNull()
    expect(parseGiftPath(`/g/base/${baseV3.address.slice(0, 41)}/1`)).toBeNull()
  })

  it('refuses an unknown chain word, the test network, and any other spelling of a word', () => {
    for (const word of ['ethereum', 'base-sepolia', 'Base', 'BNB', 'bsc', '', 'toString', '__proto__']) {
      expect(parseGiftPath(`/g/${word}/1`)).toBeNull()
      expect(parseGiftPath(`/g/${word}/${baseV3.address}/1`)).toBeNull()
    }
  })

  it('refuses to build a link to a vault Moi does not have, or one with no link word', () => {
    expect(() => giftPath(8453, '0x0000000000000000000000000000000000000001', 1n)).toThrow(RangeError)
    expect(() => giftPath(56, baseV3.address, 1n)).toThrow(RangeError)
    expect(() => giftPath(8453, flipOneLetter(baseV3.address), 1n)).toThrow(RangeError)
    expect(baseSepolia?.chainId).toBe(84532)
    expect(() => giftPath(84532, baseSepolia?.address ?? '', 1n)).toThrow(RangeError)
  })
})

describe('the key goes only in the fragment', () => {
  const path = `/g/base/${baseV3.address}/42`

  it('refuses a link whose key sits in a query, the path, or nowhere', () => {
    expect(parseGiftLink(`${origin}${path}?key=${fragment}`)).toBeNull()
    expect(parseGiftLink(`${origin}${path}?key=${fragment}#${fragment}`)).toBeNull()
    expect(parseGiftLink(`${origin}${path}?#${fragment}`)).toBeNull()
    expect(parseGiftLink(`${origin}${path}/${fragment}`)).toBeNull()
    expect(parseGiftLink(`${origin}${path}/${fragment}#${fragment}`)).toBeNull()
    expect(parseGiftLink(`${origin}${path}`)).toBeNull()
    expect(parseGiftLink(`${origin}${path}#`)).toBeNull()
  })

  it('refuses a fragment that holds more or less than the key', () => {
    expect(parseGiftLink(`${origin}${path}#${fragment}x`)).toBeNull()
    expect(parseGiftLink(`${origin}${path}#${fragment.slice(1)}`)).toBeNull()
    expect(parseGiftLink(`${origin}${path}#${fragment}&ref=x`)).toBeNull()
    expect(parseGiftLink(`${origin}${path}#key=${fragment}`)).toBeNull()
  })

  it('refuses whitespace, control characters, backslashes and other schemes', () => {
    expect(parseGiftLink(` ${origin}${path}#${fragment}`)).toBeNull()
    expect(parseGiftLink(`${origin}/g/ba\tse/${baseV3.address}/42#${fragment}`)).toBeNull()
    expect(parseGiftLink(`${origin}\\g\\base\\${baseV3.address}\\42#${fragment}`)).toBeNull()
    expect(parseGiftLink(`javascript:/g/base/${baseV3.address}/42#${fragment}`)).toBeNull()
    expect(parseGiftLink(`//evil.example${path}#${fragment}`)).toBeNull()
    expect(parseGiftLink(`${origin}${path}#${fragment}`.padEnd(2_049, 'a'))).toBeNull()
  })

  it('writes the same key bytes as an independent base64url encoder, and reads only that spelling', () => {
    expect(claimKeyFragment(key)).toBe(fragment)
    expect(parseClaimKeyFragment(`#${fragment}`, 'v3')).toBe(key)
    expect(parseClaimKeyFragment(fragment, 'v2-base')).toBe(key)
    // The last base64url character holds 6 bits but only 4 of them are key bits; a different last character with
    // the same top bits decodes to the same 32 bytes and must not count as the key.
    const last = fragment.at(-1) ?? ''
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const twin = alphabet[alphabet.indexOf(last) ^ 1] ?? ''
    expect(parseClaimKeyFragment(`${fragment.slice(0, -1)}${twin}`, 'v3')).toBeNull()
  })

  it('refuses to build or read a key that is not a private key', () => {
    const zero = `0x${'0'.repeat(64)}` as Hex
    const order = '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141' as Hex
    for (const bad of [zero, order, key.slice(0, 64) as Hex]) {
      expect(() => giftLink(origin, 8453, baseV3.address, 1n, bad)).toThrow(TypeError)
    }
    expect(parseClaimKeyFragment(Buffer.alloc(32).toString('base64url'), 'v3')).toBeNull()
    expect(parseClaimKeyFragment(zero, 'v1-bnb')).toBeNull()
  })
})

describe('gift ids', () => {
  it('refuses zero, leading zeros, signs, decimals, exponents, hex, spaces and anything past uint256', () => {
    for (const id of ['0', '01', '-1', '+1', '1.5', '1e3', '0x1', ' 1', '1 ', '', (maxUint256 + 1n).toString(), '١']) {
      expect(parseGiftPath(`/g/base/${baseV3.address}/${id}`)).toBeNull()
      expect(parseGiftPath(`/g/bnb/${id}`)).toBeNull()
    }
    expect(parseGiftPath(`/g/base/${baseV3.address}/${maxUint256}`)?.giftId).toBe(maxUint256)
  })

  it('refuses extra segments and a trailing slash', () => {
    expect(parseGiftPath(`/g/base/${baseV3.address}/42/`)).toBeNull()
    expect(parseGiftPath('/g/base/42/')).toBeNull()
    expect(parseGiftPath(`/g/base/${baseV3.address}/42/1`)).toBeNull()
    expect(parseGiftPath(`g/base/${baseV3.address}/42`)).toBeNull()
    expect(parseGiftPath(`/x/base/${baseV3.address}/42`)).toBeNull()
  })

  it('refuses to build a link for a gift id outside 1 to uint256', () => {
    for (const id of [0n, -1n, maxUint256 + 1n]) expect(() => giftPath(8453, baseV3.address, id)).toThrow(RangeError)
  })
})

describe('the parsed vault is always the registry record', () => {
  it('so a caller never gets an address built from the path', () => {
    const read = parseGiftPath(`/g/base/${baseV3.address.toLowerCase()}/1`)
    expect(read?.vault.address).toBe(getAddress(baseV3.address))
    expect(Object.isFrozen(read)).toBe(true)
  })
})
