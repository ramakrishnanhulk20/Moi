import { keccak256, stringToBytes, type Hex } from 'viem'

/**
 * The exact sentence a claimer and a sender tick before any approval or quote (C22). It is versioned: a new
 * wording gets a new constant and a new hash, and old approvals keep the hash of the words their claimer saw.
 * Plain ASCII on purpose, so every browser and server encodes it to the same bytes.
 */
export const DECLARATION_V1 =
  'I am not a resident of, or located in, the United States or its territories, the United Kingdom, Canada, ' +
  'Australia, Singapore, or any place under comprehensive US sanctions, and I am not claiming or sending on ' +
  'behalf of anyone who is.'

/** keccak256 of the UTF-8 bytes of `text`. This is the hash stored with each approval (C25). */
export function declarationHash(text: string): Hex {
  if (typeof text !== 'string' || text.length === 0) throw new TypeError('declarationHash needs the wording.')
  return keccak256(stringToBytes(text))
}

// Written out rather than computed at load, so a changed sentence fails the test instead of quietly moving
// every new approval onto a hash nobody reviewed.
export const DECLARATION_V1_HASH: Hex = '0x9a1834989d2c6e8eb215541210e47d4ae0157f99ea258d66b34127f8208192fa'
