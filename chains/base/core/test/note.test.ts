// Not covered here: a real browser. These tests run the note module on Node's Web Crypto, which implements the
// same standard, and check its output against Node's own separate cipher and HKDF code. They do not prove the
// claim key stays in the tab (C35) or how a page shows a note (C36); those are checked in the web app.
import { createCipheriv, createDecipheriv, hkdfSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { bytesToHex, hexToBytes, type Address, type Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_PUBLIC_TEXT_BYTES,
  MAX_SEALED_TEXT_BYTES,
  NOTE_MAX_BYTES,
  cleanNoteText,
  openNote,
  publicNote,
  sealNote,
  type NoteContext,
} from '../src/note.ts'

const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const otherVault: Address = '0x00434fD1d626a29F3EfA9C5116F72CaA56EB7D84'
const context: NoteContext = { chainId: 8453, vault }
const claimKey: Hex = `0x${'11'.repeat(32)}`
const otherKey: Hex = `0x${'22'.repeat(32)}`

const utf8 = (text: string) => new TextEncoder().encode(text)
const sealedOf = async (text: string, key = claimKey, ctx = context) => {
  const result = await sealNote(text, key, ctx)
  if (!result.ok) throw new Error(`seal refused: ${result.reason}`)
  return result.note
}

// The scheme written a second time with Node's own HKDF and AES-GCM, so the module is checked against an
// implementation it shares no code with.
function nodeKeyAndAad(key: Hex, ctx: NoteContext) {
  const info = Buffer.alloc(48)
  info.writeBigUInt64BE(BigInt(ctx.chainId), 0)
  Buffer.from(hexToBytes(ctx.vault)).copy(info, 8)
  Buffer.from(hexToBytes(privateKeyToAddress(key))).copy(info, 28)
  const aesKey = Buffer.from(hkdfSync('sha256', hexToBytes(key), Buffer.from('moi-note-v1'), info, 32))
  return { aesKey, aad: Buffer.concat([Buffer.from([1]), info]) }
}

function nodeSealFrame(frame: Uint8Array, iv: Uint8Array, key = claimKey, ctx = context): Hex {
  const { aesKey, aad } = nodeKeyAndAad(key, ctx)
  const cipher = createCipheriv('aes-256-gcm', aesKey, iv)
  cipher.setAAD(aad)
  const body = Buffer.concat([cipher.update(frame), cipher.final(), cipher.getAuthTag()])
  return bytesToHex(Buffer.concat([Buffer.from([1]), iv, body]))
}

function nodeOpenFrame(note: Hex, key = claimKey, ctx = context): Buffer {
  const bytes = Buffer.from(hexToBytes(note))
  const { aesKey, aad } = nodeKeyAndAad(key, ctx)
  const decipher = createDecipheriv('aes-256-gcm', aesKey, bytes.subarray(1, 13))
  decipher.setAAD(aad)
  decipher.setAuthTag(bytes.subarray(bytes.length - 16))
  return Buffer.concat([decipher.update(bytes.subarray(13, bytes.length - 16)), decipher.final()])
}

function frameOf(text: Uint8Array, frameBytes: number, claimedLength = text.length): Uint8Array {
  const frame = new Uint8Array(frameBytes)
  new DataView(frame.buffer).setUint16(0, claimedLength)
  frame.set(text, 2)
  return frame
}

afterEach(() => vi.restoreAllMocks())

describe('sealNote and openNote', () => {
  it.each([
    ['a short note', 'Happy birthday, Anna.'],
    ['Tamil', 'பிறந்தநாள் வாழ்த்துக்கள்'],
    ['emoji joined by zero-width joiners', 'for the 👩‍👩‍👧‍👦'],
    ['line breaks', 'one\ntwo\n\nthree'],
  ])('opens %s under the same claim key, chain and vault', async (_, text) => {
    const note = await sealedOf(text)
    expect(await openNote(note, context, claimKey)).toEqual({ kind: 'text', text, sealed: true })
  })

  it.each([
    // 31 bytes of version, nonce, tag and length come first, so 1 byte of text just fills the first word.
    [1, 32],
    [2, 64],
    [33, 64],
    [34, 96],
    [MAX_SEALED_TEXT_BYTES, NOTE_MAX_BYTES],
  ])('a %i byte text makes a %i byte note, always whole 32-byte words and never over the vault cap', async (textBytes, noteBytes) => {
    const note = await sealedOf('a'.repeat(textBytes))
    expect((note.length - 2) / 2).toBe(noteBytes)
    expect(await openNote(note, context, claimKey)).toEqual({ kind: 'text', text: 'a'.repeat(textBytes), sealed: true })
  })

  it('refuses a text one byte over the limit, counted in UTF-8 bytes, not characters', async () => {
    expect(MAX_SEALED_TEXT_BYTES).toBe(481)
    expect(await sealNote('a'.repeat(482), claimKey, context)).toEqual({ ok: false, reason: 'too_long' })
    // 161 three-byte letters are 483 bytes.
    expect(await sealNote('வ'.repeat(161), claimKey, context)).toEqual({ ok: false, reason: 'too_long' })
    expect((await sealNote('வ'.repeat(160), claimKey, context)).ok).toBe(true)
  })

  it('seals the same text differently every time, and every copy opens', async () => {
    const first = await sealedOf('same words')
    const second = await sealedOf('same words')
    expect(first).not.toBe(second)
    expect(await openNote(first, context, claimKey)).toEqual(await openNote(second, context, claimKey))
  })

  it('the text does not appear in the sealed note', async () => {
    const note = await sealedOf('a secret between us')
    expect(Buffer.from(hexToBytes(note)).includes(Buffer.from('secret'))).toBe(false)
  })

  it('matches a separate implementation: Node opens what the module sealed, and the module opens what Node sealed', async () => {
    const note = await sealedOf('checked twice')
    const frame = nodeOpenFrame(note)
    expect(frame.readUInt16BE(0)).toBe(13)
    expect(frame.subarray(2, 15).toString('utf8')).toBe('checked twice')
    expect(frame.subarray(15).every((byte) => byte === 0)).toBe(true)

    const iv = Buffer.from('000102030405060708090a0b', 'hex')
    const byNode = nodeSealFrame(frameOf(utf8('checked twice'), 35), iv)
    expect(await openNote(byNode, context, claimKey)).toEqual({ kind: 'text', text: 'checked twice', sealed: true })

    // With the nonce fixed, both implementations produce the same bytes.
    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      if (array !== null) new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(iv)
      return array
    })
    expect(await sealedOf('checked twice')).toBe(byNode)
  })

  it.each([
    ['another claim key', otherKey, context],
    ['another vault', claimKey, { chainId: 8453, vault: otherVault }],
    ['another chain', claimKey, { chainId: 84532, vault }],
  ] as const)('does not open under %s', async (_, key, ctx) => {
    const note = await sealedOf('for one gift only')
    expect(await openNote(note, ctx, key)).toEqual({ kind: 'unreadable', reason: 'wrong_key_or_changed' })
  })

  it('does not open once any byte of the nonce, the ciphertext or the tag is changed', async () => {
    const note = hexToBytes(await sealedOf('tamper with me'))
    for (const index of [1, 12, 13, 20, note.length - 16, note.length - 1]) {
      const changed = Uint8Array.from(note)
      changed[index] = (changed[index] ?? 0) ^ 0x01
      expect(await openNote(bytesToHex(changed), context, claimKey)).toEqual({ kind: 'unreadable', reason: 'wrong_key_or_changed' })
    }
  })

  it('a sealed note without the claim key is locked, never guessed at', async () => {
    expect(await openNote(await sealedOf('private'), context)).toEqual({ kind: 'locked' })
  })

  it('an empty or whitespace-only text is no note at all', async () => {
    expect(await sealNote('', claimKey, context)).toEqual({ ok: true, note: '0x' })
    expect(await sealNote('  \n ', claimKey, context)).toEqual({ ok: true, note: '0x' })
    expect(await openNote('0x', context, claimKey)).toEqual({ kind: 'none' })
  })

  it.each([
    ['a NUL', 'a\u0000b'],
    ['a tab', 'a\tb'],
    ['an escape character', 'a\u001bb'],
    ['a right-to-left override', 'abc‮def'],
    ['a directional isolate', 'abc⁦def'],
    ['a lone surrogate', 'a\ud800b'],
  ])('refuses %s, so the sender sees exactly what the receiver will', async (_, text) => {
    expect(await sealNote(text, claimKey, context)).toEqual({ ok: false, reason: 'bad_characters' })
    expect(publicNote(text)).toEqual({ ok: false, reason: 'bad_characters' })
  })

  it('stores one form of the text: Windows line endings become line feeds and letters are composed', async () => {
    expect(await openNote(await sealedOf('one\r\ntwo\rthree'), context, claimKey)).toEqual({
      kind: 'text',
      text: 'one\ntwo\nthree',
      sealed: true,
    })
    expect(await openNote(await sealedOf('café'), context, claimKey)).toEqual({ kind: 'text', text: 'café', sealed: true })
  })

  it.each([
    ['a claim key that is not 32 bytes', '0x1234'],
    ['a claim key that is not hex', `0x${'zz'.repeat(32)}`],
    ['the zero key', `0x${'00'.repeat(32)}`],
    ['a key at the curve order', '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'],
  ])('throws for %s, on sealing and on opening', async (_, key) => {
    await expect(sealNote('hello', key as Hex, context)).rejects.toThrow(TypeError)
    await expect(openNote(await sealedOf('hello'), context, key as Hex)).rejects.toThrow(TypeError)
  })

  it.each([
    ['a chain id of zero', { chainId: 0, vault }],
    ['a vault that is not an address', { chainId: 8453, vault: '0x1234' as Address }],
  ])('throws for %s', async (_, ctx) => {
    await expect(sealNote('hello', claimKey, ctx)).rejects.toThrow(TypeError)
    await expect(openNote('0x', ctx, claimKey)).rejects.toThrow(TypeError)
  })
})

describe('openNote on notes we did not write', () => {
  const iv = Buffer.alloc(12, 7)

  it.each([
    ['a length of zero', frameOf(new Uint8Array(0), 35, 0)],
    ['a length past the end of the frame', frameOf(utf8('hi'), 35, 40)],
    ['padding that is not zero', (() => {
      const frame = frameOf(utf8('hi'), 35)
      frame[34] = 1
      return frame
    })()],
    ['text that is not UTF-8', frameOf(Uint8Array.from([0xff, 0xfe]), 35)],
  ])('malformed: a sealed note with %s, even under the right key', async (_, frame) => {
    expect(await openNote(nodeSealFrame(frame, iv), context, claimKey)).toEqual({ kind: 'unreadable', reason: 'malformed' })
  })

  it('cleans a sealed text that carries characters our page never seals', async () => {
    const crafted = nodeSealFrame(frameOf(utf8('pay‮ me\u0000 now'), 35 + 32), iv)
    expect(await openNote(crafted, context, claimKey)).toEqual({ kind: 'text', text: 'pay me now', sealed: true })
  })

  it('malformed: a sealed note that is not whole 32-byte words, or over 512 bytes, or not hex', async () => {
    const note = await sealedOf('whole words')
    expect(await openNote(`${note}00` as Hex, context, claimKey)).toEqual({ kind: 'unreadable', reason: 'malformed' })
    expect(await openNote(`0x01${'00'.repeat(NOTE_MAX_BYTES)}` as Hex, context, claimKey)).toEqual({ kind: 'unreadable', reason: 'malformed' })
    expect(await openNote('0x0' as Hex, context, claimKey)).toEqual({ kind: 'unreadable', reason: 'malformed' })
    expect(await openNote('hello' as Hex, context, claimKey)).toEqual({ kind: 'unreadable', reason: 'malformed' })
  })

  it('unknown_format: a first byte we never write', async () => {
    expect(await openNote(`0x02${'00'.repeat(31)}` as Hex, context, claimKey)).toEqual({ kind: 'unreadable', reason: 'unknown_format' })
    expect(await openNote('0xff' as Hex, context)).toEqual({ kind: 'unreadable', reason: 'unknown_format' })
  })
})

describe('publicNote', () => {
  it('a drop note is readable by anyone, with no key', async () => {
    const result = publicNote('Welcome, holders.')
    expect(result).toEqual({ ok: true, note: bytesToHex(Buffer.concat([Buffer.from([0]), Buffer.from('Welcome, holders.')])) })
    if (!result.ok) throw new Error('unreachable')
    expect(await openNote(result.note, context)).toEqual({ kind: 'text', text: 'Welcome, holders.', sealed: false })
  })

  it('holds up to 511 bytes and refuses 512', () => {
    expect(MAX_PUBLIC_TEXT_BYTES).toBe(511)
    const longest = publicNote('a'.repeat(511))
    expect(longest.ok && (longest.note.length - 2) / 2).toBe(NOTE_MAX_BYTES)
    expect(publicNote('a'.repeat(512))).toEqual({ ok: false, reason: 'too_long' })
  })

  it('an empty text is no note', () => {
    expect(publicNote('   ')).toEqual({ ok: true, note: '0x' })
  })

  it('a public note from the chain is cleaned before it is shown, and bad UTF-8 is malformed', async () => {
    const crafted = bytesToHex(Buffer.concat([Buffer.from([0]), Buffer.from('click‮ here\u0007')]))
    expect(await openNote(crafted, context)).toEqual({ kind: 'text', text: 'click here', sealed: false })
    expect(await openNote('0x00fffe', context)).toEqual({ kind: 'unreadable', reason: 'malformed' })
    expect(await openNote('0x00', context)).toEqual({ kind: 'none' })
  })
})

describe('cleanNoteText', () => {
  it('keeps letters, emoji, line feeds and the zero-width joiner; removes controls and bidirectional overrides', () => {
    expect(cleanNoteText('a‍b\nc')).toBe('a‍b\nc')
    expect(cleanNoteText('a\u0085b\u009Fc‪d⁩e')).toBe('abcde')
  })
})

describe('the note module in the browser', () => {
  it('imports only viem, so the claim page can load it without any server code', () => {
    const source = readFileSync(new URL('../src/note.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/^import .* from '([^']+)'$/gm)].map((match) => match[1])
    expect(imports).toEqual(['viem', 'viem/accounts'])
    // Node's Buffer global, not the ArrayBuffer type every browser has.
    expect(source).not.toMatch(/node:|process\.env|(?<![A-Za-z])Buffer\b/)
  })
})
