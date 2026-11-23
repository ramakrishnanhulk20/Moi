import { bytesToHex, getAddress, hexToBytes, isAddress, isHex, type Address, type Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'

// This module runs in the browser: the claim key it works with never leaves the tab (C35), so it must import
// nothing that only exists on a server. It uses Web Crypto, which browsers and Node both provide.

/** The vault's own cap on a note (GiftVault.MAX_NOTE_BYTES). */
export const NOTE_MAX_BYTES = 512

const VERSION_PUBLIC = 0
const VERSION_SEALED = 1
const IV_BYTES = 12
const TAG_BYTES = 16
const LENGTH_BYTES = 2
const SEALED_OVERHEAD = 1 + IV_BYTES + TAG_BYTES
// A sealed note is always a whole number of 32-byte words, so the chain shows its length only to the nearest
// word, at no extra storage cost: the vault stores notes in 32-byte slots anyway.
const WORD = 32

/** The longest text a sealed note holds, in UTF-8 bytes: 512 less the version, nonce, tag and length. */
export const MAX_SEALED_TEXT_BYTES = NOTE_MAX_BYTES - SEALED_OVERHEAD - LENGTH_BYTES
/** The longest text a public note holds, in UTF-8 bytes: 512 less the version byte. */
export const MAX_PUBLIC_TEXT_BYTES = NOTE_MAX_BYTES - 1

const KEY_SALT = new TextEncoder().encode('moi-note-v1')

// C36: control characters other than a line break, and the bidirectional overrides, embeddings and isolates,
// which can make shown text read differently from what was written.
const UNSAFE_CHARACTERS = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F‪-‮⁦-⁩]/gu

/** The vault a note belongs to. A note sealed for one vault or chain never opens on another. */
export type NoteContext = Readonly<{ chainId: number; vault: Address }>

export type NoteResult =
  | Readonly<{ ok: true; note: Hex }>
  | Readonly<{ ok: false; reason: 'too_long' | 'bad_characters' }>

export type OpenedNote =
  | Readonly<{ kind: 'none' }>
  | Readonly<{ kind: 'text'; text: string; sealed: boolean }>
  | Readonly<{ kind: 'locked' }>
  | Readonly<{ kind: 'unreadable'; reason: 'wrong_key_or_changed' | 'unknown_format' | 'malformed' }>

/**
 * A note in the one form both sides use: line endings as a single line feed, Unicode composed (NFC), and every
 * character UNSAFE_CHARACTERS names removed. sealNote and publicNote refuse text this would change, so a sender
 * sees exactly what the receiver will; openNote applies it to whatever the chain holds, because anyone can
 * create a gift without our page (C36).
 */
export function cleanNoteText(text: string): string {
  return text.replace(/\r\n?/g, '\n').normalize('NFC').replace(UNSAFE_CHARACTERS, '')
}

/**
 * Seals a personal gift's note so that only someone holding the gift link can read it (C38). The key is
 * derived from the claim key with HKDF-SHA256, bound to this chain, vault and claim key address, and is used
 * once, with AES-256-GCM under a random 96-bit nonce. The note is `0x01 | nonce | ciphertext | tag`, where the
 * plaintext is a 2-byte length, the UTF-8 text and zero padding up to a whole number of 32-byte words.
 * - `{ ok: true, note: '0x' }` for text that is empty or only whitespace: there is no note to store.
 * - 'too_long' above MAX_SEALED_TEXT_BYTES bytes of UTF-8.
 * - 'bad_characters' for anything cleanNoteText would remove, and for text that is not well-formed Unicode.
 * Throws TypeError for a claim key that is not a valid 32-byte private key, or a malformed context.
 */
export async function sealNote(text: string, claimKey: Hex, context: NoteContext): Promise<NoteResult> {
  const { key, associated } = await noteKey(claimKey, context)
  const bytes = textBytes(text)
  if (bytes === 'bad_characters') return { ok: false, reason: bytes }
  if (bytes.length === 0) return { ok: true, note: '0x' }
  if (bytes.length > MAX_SEALED_TEXT_BYTES) return { ok: false, reason: 'too_long' }

  const frame = new Uint8Array(frameLength(bytes.length))
  new DataView(frame.buffer).setUint16(0, bytes.length)
  frame.set(bytes, LENGTH_BYTES)
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const sealed = new Uint8Array(
    await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: associated, tagLength: 8 * TAG_BYTES }, key, frame),
  )
  const note = new Uint8Array(1 + IV_BYTES + sealed.length)
  note[0] = VERSION_SEALED
  note.set(iv, 1)
  note.set(sealed, 1 + IV_BYTES)
  return { ok: true, note: bytesToHex(note) }
}

/**
 * A drop's note, which anyone can read on the chain (C38: the send page says so). The note is `0x00 | UTF-8`.
 * Same answers as sealNote, with MAX_PUBLIC_TEXT_BYTES as the limit.
 */
export function publicNote(text: string): NoteResult {
  const bytes = textBytes(text)
  if (bytes === 'bad_characters') return { ok: false, reason: bytes }
  if (bytes.length === 0) return { ok: true, note: '0x' }
  if (bytes.length > MAX_PUBLIC_TEXT_BYTES) return { ok: false, reason: 'too_long' }
  const note = new Uint8Array(1 + bytes.length)
  note[0] = VERSION_PUBLIC
  note.set(bytes, 1)
  return { ok: true, note: bytesToHex(note) }
}

/**
 * Reads the note a gift carries on the chain. Whatever it returns as text has been through cleanNoteText, so it
 * is safe to show as plain text; the page still labels it as the sender's and never makes it a link (C36).
 * - 'none' for an empty note, or one whose text is empty once cleaned.
 * - 'text' with `sealed: false` for a public note, `sealed: true` for a sealed one opened with `claimKey`.
 * - 'locked' for a sealed note when no claim key is given.
 * - 'unreadable': 'wrong_key_or_changed' when the sealed note does not open under this claim key, chain and
 *   vault (a wrong link, another vault, or a note altered after sealing; the cipher cannot tell these apart);
 *   'unknown_format' for a first byte we never write; 'malformed' for a note that is not hex, is over 512
 *   bytes, is not valid UTF-8, or whose sealed layout is not one sealNote produces.
 * Throws TypeError for a claim key that is not a valid 32-byte private key, or a malformed context.
 */
export async function openNote(note: Hex, context: NoteContext, claimKey?: Hex): Promise<OpenedNote> {
  const parsedContext = parseContext(context)
  if (typeof note !== 'string' || !isHex(note, { strict: true }) || note.length % 2 !== 0) return unreadable('malformed')
  // A copy on its own buffer, which is what Web Crypto's types ask for.
  const bytes = Uint8Array.from(hexToBytes(note))
  if (bytes.length === 0) return { kind: 'none' }
  if (bytes.length > NOTE_MAX_BYTES) return unreadable('malformed')

  const version = bytes[0]
  if (version === VERSION_PUBLIC) return shown(bytes.subarray(1), false)
  if (version !== VERSION_SEALED) return unreadable('unknown_format')
  if (bytes.length % WORD !== 0) return unreadable('malformed')
  if (claimKey === undefined) return { kind: 'locked' }

  const { key, associated } = await noteKey(claimKey, parsedContext)
  let frame: Uint8Array
  try {
    frame = new Uint8Array(
      await globalThis.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: bytes.subarray(1, 1 + IV_BYTES), additionalData: associated, tagLength: 8 * TAG_BYTES },
        key,
        bytes.subarray(1 + IV_BYTES),
      ),
    )
  } catch {
    return unreadable('wrong_key_or_changed')
  }
  // What follows was authenticated under the claim key, so a failure here means the sealer wrote a layout
  // sealNote never does, not that someone altered it on the way.
  if (frame.length < LENGTH_BYTES + 1) return unreadable('malformed')
  const length = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint16(0)
  if (length === 0 || length > frame.length - LENGTH_BYTES) return unreadable('malformed')
  if (frame.subarray(LENGTH_BYTES + length).some((byte) => byte !== 0)) return unreadable('malformed')
  return shown(frame.subarray(LENGTH_BYTES, LENGTH_BYTES + length), true)
}

function shown(utf8: Uint8Array, sealed: boolean): OpenedNote {
  let decoded: string
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(utf8)
  } catch {
    return unreadable('malformed')
  }
  const text = cleanNoteText(decoded)
  return text.trim() === '' ? { kind: 'none' } : { kind: 'text', text, sealed }
}

function unreadable(reason: 'wrong_key_or_changed' | 'unknown_format' | 'malformed'): OpenedNote {
  return { kind: 'unreadable', reason }
}

// The UTF-8 bytes of a note, empty for no note at all, or 'bad_characters' when cleaning would change the text
// or it holds a lone surrogate, which no encoder can carry faithfully.
function textBytes(text: string): Uint8Array | 'bad_characters' {
  if (typeof text !== 'string') return 'bad_characters'
  const plain = text.replace(/\r\n?/g, '\n').normalize('NFC')
  if (cleanNoteText(plain) !== plain) return 'bad_characters'
  if (plain.trim() === '') return new Uint8Array(0)
  const bytes = new TextEncoder().encode(plain)
  if (new TextDecoder().decode(bytes) !== plain) return 'bad_characters'
  return bytes
}

// The smallest plaintext frame that holds the length and the text and makes the whole note a multiple of WORD.
function frameLength(textLength: number): number {
  const whole = Math.ceil((SEALED_OVERHEAD + LENGTH_BYTES + textLength) / WORD) * WORD
  return whole - SEALED_OVERHEAD
}

function parseContext(context: NoteContext): NoteContext {
  if (typeof context !== 'object' || context === null) throw new TypeError('The note context is missing.')
  const { chainId, vault } = context
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new TypeError('chainId must be a positive integer.')
  if (typeof vault !== 'string' || !isAddress(vault)) throw new TypeError('vault must be an address.')
  return { chainId, vault: getAddress(vault) }
}

// The note key and the data the cipher authenticates with it. Both bind the chain, the vault and the claim key's
// address, so a note copied to another gift, vault or chain fails to open instead of opening as something else.
async function noteKey(claimKey: Hex, context: NoteContext): Promise<{ key: CryptoKey; associated: Uint8Array<ArrayBuffer> }> {
  const { chainId, vault } = parseContext(context)
  if (typeof claimKey !== 'string' || !isHex(claimKey, { strict: true }) || claimKey.length !== 66) {
    throw new TypeError('The claim key must be a 32-byte private key.')
  }
  let claimAddress: Address
  try {
    claimAddress = privateKeyToAddress(claimKey)
  } catch {
    throw new TypeError('The claim key must be a 32-byte private key.')
  }
  const info = new Uint8Array(8 + 20 + 20)
  new DataView(info.buffer).setBigUint64(0, BigInt(chainId))
  info.set(hexToBytes(vault), 8)
  info.set(hexToBytes(claimAddress), 28)
  const associated = new Uint8Array(1 + info.length)
  associated[0] = VERSION_SEALED
  associated.set(info, 1)

  const subtle = globalThis.crypto.subtle
  const material = await subtle.importKey('raw', Uint8Array.from(hexToBytes(claimKey)), 'HKDF', false, ['deriveKey'])
  const key = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: KEY_SALT, info },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
  return { key, associated }
}
