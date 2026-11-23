// Not covered here: whether the wording is legally sufficient (the founder reviews it before launch), and whether the
// claim page shows these exact words; that is checked when the page is built.
import { keccak256, toHex } from 'viem'
import { describe, expect, it } from 'vitest'
import { DECLARATION_V1, DECLARATION_V1_HASH, declarationHash } from '../src/declaration.ts'

describe('declaration', () => {
  it('is the exact sentence approved for version 1', () => {
    expect(DECLARATION_V1).toBe(
      'I am not a resident of, or located in, the United States or its territories, the United Kingdom, ' +
        'Canada, Australia, Singapore, or any place under comprehensive US sanctions, and I am not claiming or ' +
        'sending on behalf of anyone who is.',
    )
  })

  it('is plain printable ASCII, so its UTF-8 bytes are the same everywhere', () => {
    expect(DECLARATION_V1).toMatch(/^[\x20-\x7e]+$/)
  })

  it('has the precomputed hash, also reached through the hex form of the same bytes', () => {
    expect(declarationHash(DECLARATION_V1)).toBe(DECLARATION_V1_HASH)
    expect(keccak256(toHex(DECLARATION_V1))).toBe(DECLARATION_V1_HASH)
  })

  it('gives a different hash for any change, even one trailing space', () => {
    expect(declarationHash(`${DECLARATION_V1} `)).not.toBe(DECLARATION_V1_HASH)
    expect(declarationHash(DECLARATION_V1.replace('Canada', 'canada'))).not.toBe(DECLARATION_V1_HASH)
  })

  it('refuses empty wording', () => {
    expect(() => declarationHash('')).toThrow(TypeError)
  })
})
