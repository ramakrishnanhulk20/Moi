import {
  BAD_REPLY,
  readChallenge,
  readOrder,
  readPrice,
  readRelayed,
  readReply,
  termsBody,
  type BnbChallenge,
  type BnbOrder,
  type BnbPrice,
  type BnbPriceAsk,
  type BnbQuoteAsk,
  type BnbRefused,
  type BnbRelayAsk,
  type BnbRelayed,
} from '@moi/bnb/escrow/buyOrder'
import { BNB_DECLARATION_V1_HASH } from '@moi/bnb/escrow/region'
import type { Address } from 'viem'
import { postJson } from './buyCommon.ts'

// The four BNB Chain purchase routes as the send page asks them: the price while the sender types, then the payer
// proof, the quote and the relay. The terms are written and each reply is read by @moi/bnb/escrow/buyOrder, the
// same code the sender agent uses; a refusal keeps the server's own code, and anything else is 'bad_reply'. Nothing
// here judges whether an order is right for the gift: @moi/bnb/escrow/orderCheck does that.

const CHAIN_ID = 56
const PRICE_PATH = '/api/bnb/buy-price'
const CHALLENGE_PATH = '/api/bnb/buy-challenge'
const QUOTE_PATH = '/api/bnb/buy-quote'
const RELAY_PATH = '/api/bnb/buy-relay'

/** No answer at all: the network failed or the request was called off. */
export type BnbUnreachable = Readonly<{ kind: 'unreachable' }>
type BnbAnswer<T> = T | BnbRefused | BnbUnreachable

type Options = Readonly<{ signal?: AbortSignal }>

const UNREACHABLE: BnbUnreachable = Object.freeze({ kind: 'unreachable' })

// A reply larger than any Moi sends is a bad reply; every other failure to post counts as no answer.
async function ask<T>(path: string, body: unknown, read: (body: unknown) => T, options?: Options): Promise<BnbAnswer<T>> {
  let reply: Awaited<ReturnType<typeof postJson>>
  try {
    reply = await postJson(path, body, options)
  } catch (error) {
    return error instanceof RangeError ? BAD_REPLY : UNREACHABLE
  }
  return readReply(reply.status, reply.body, read)
}

/**
 * POST /api/bnb/buy-price { chainId: 56, vault, token, slots, amountIn }: what quoteVaultBuy would buy now, with no
 * wallet, session or signature. Answers { kind: 'price', block, stockOut, minStockOut, sharesPerSlotAtLeast } only when
 * 0 < minStockOut <= stockOut and sharesPerSlotAtLeast is minStockOut / slots rounded down; else 'bad_reply'.
 * `amountIn` is BSC-USD in its 18-decimal units.
 */
export function bnbPrice(priceAsk: BnbPriceAsk, options?: Options): Promise<BnbAnswer<BnbPrice>> {
  const body = { chainId: CHAIN_ID, vault: priceAsk.vault, token: priceAsk.token, slots: priceAsk.slots, amountIn: priceAsk.amountIn.toString() }
  return ask(PRICE_PATH, body, (reply) => readPrice(reply, priceAsk.slots), options)
}

/** POST /api/bnb/buy-challenge { chainId: 56, vault, payer }. Answers { kind: 'challenge', typedData } and nothing else. */
export function bnbChallenge(challengeAsk: Readonly<{ vault: Address; payer: Address }>, options?: Options): Promise<BnbAnswer<BnbChallenge>> {
  return ask(CHALLENGE_PATH, { chainId: CHAIN_ID, vault: challengeAsk.vault, payer: challengeAsk.payer }, readChallenge, options)
}

/**
 * POST /api/bnb/buy-quote with exactly the keys bnbBuy.ts parseQuoteBody reads: chain 56, the vault, the payer, the
 * terms with every number as decimal text, the note, amountIn, BNB Chain's declaration hash, the key proof, the path
 * and the payer proof. Answers the order on the asked path, every number back as a bigint, or 'bad_reply' for an
 * order on another path, with a key missing or extra, or a field of the wrong kind.
 */
export function bnbQuote(quoteAsk: BnbQuoteAsk, options?: Options): Promise<BnbAnswer<BnbOrder>> {
  const body = {
    chainId: CHAIN_ID,
    vault: quoteAsk.vault,
    payer: quoteAsk.payer,
    terms: termsBody(quoteAsk.terms),
    note: quoteAsk.note,
    amountIn: quoteAsk.amountIn.toString(),
    declarationHash: BNB_DECLARATION_V1_HASH.toLowerCase(),
    keyProof: quoteAsk.keyProof,
    path: quoteAsk.path,
    payerProof: { nonce: quoteAsk.payerProof.nonce, signature: quoteAsk.payerProof.signature },
  }
  return ask(QUOTE_PATH, body, (reply) => readOrder(reply, quoteAsk.path), options)
}

/**
 * POST /api/bnb/buy-relay with exactly the keys bnbBuy.ts parseRelayBody reads. The route goes by its hash only: the
 * bytes stay on Moi's server. Answers { kind: 'sent', hash, blockNumber, bought, reused } as a lead to read back from
 * the chain, never as proof of a gift.
 */
export function bnbRelay(relayAsk: BnbRelayAsk, options?: Options): Promise<BnbAnswer<BnbRelayed>> {
  const { buy } = relayAsk
  const body = {
    chainId: CHAIN_ID,
    vault: relayAsk.vault,
    terms: termsBody(relayAsk.terms),
    note: relayAsk.note,
    keyProof: relayAsk.keyProof,
    buy: { payer: buy.payer, amountIn: buy.amountIn.toString(), minStockOut: buy.minStockOut.toString(), deadline: buy.deadline.toString() },
    routeHash: relayAsk.routeHash,
    permitNonce: relayAsk.permitNonce.toString(),
    permitSignature: relayAsk.permitSignature,
    serverOk: relayAsk.serverOk,
  }
  return ask(RELAY_PATH, body, readRelayed, options)
}
