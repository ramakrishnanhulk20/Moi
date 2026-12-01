import { giftLink, type GiftRoute } from '@moi/base/link'
import { getAddress, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { chainTime, latestBlock, vaultFor } from './giftRead.ts'
import { findGiftByKey, giftIdFromLogs, readBackGift, readNextGiftId, readTokenBalance, revertName, waitMined } from './sendChain.ts'
import type { GiftIntent } from './sendCheck.ts'
import type { RecoveryIO } from './sendRecovery.ts'
import { requestGift, signKeyProof, type GiftAsk } from './sendRequest.ts'
import type { SendPorts, SendWalletPort } from './sendRun.ts'
import { dropMaking, finishMaking, keepMaking, patchMaking, type MakingGift } from './sentGifts.ts'

// The send flow's ports, wired to the real chain, the real server and the browser's own storage.

/** Everything a send needs besides the wallet, for one gift. */
export function livePorts(wallet: SendWalletPort, chainId: number, intent: GiftIntent): SendPorts {
  return {
    wallet,
    chain: {
      now: () => chainTime(chainId),
      nextGiftId: () => readNextGiftId(chainId, intent.vault),
      mined: (hash) => waitMined(chainId, hash),
      giftIdFromLogs: (logs) => giftIdFromLogs(logs, intent.vault, intent.buyer, intent.claimKeyAddress),
      readBack: (firstId, hint) => readBackGift(chainId, intent.vault, intent.claimKeyAddress, intent.buyer, firstId, hint),
      stockBalance: () => readTokenBalance(chainId, intent.stock, intent.buyer),
      revertName: (call, blockNumber) => revertName(chainId, intent.buyer, call, blockNumber),
    },
    store: { keep: keepMaking, patch: patchMaking, finish: finishMaking },
    ask: requestGift,
  }
}

/** What settling a saved key needs: the vault to ask, the chain's latest block, and the browser's lists. */
export const liveRecovery: RecoveryIO = {
  find: async (making, blockNumber) => {
    const vault = vaultFor(making.chainId)
    if (vault === undefined) return 'unreadable'
    return findGiftByKey(making.chainId, vault, privateKeyToAccount(making.claimKey).address, getAddress(making.sender), BigInt(making.firstId), blockNumber)
  },
  now: (chainId) => latestBlock(chainId),
  finish: finishMaking,
  drop: (claimKey) => void dropMaking(claimKey),
}

/** What the sender chose, as the four calls must state it. The key signs its proof here, in the browser. */
export async function intentOf(ask: GiftAsk, vault: Address): Promise<GiftIntent> {
  return {
    buyer: ask.buyer,
    stock: ask.stock,
    usdcIn: ask.usdcIn,
    vault,
    people: ask.people,
    claimKeyAddress: privateKeyToAccount(ask.claimKey).address,
    expiry: ask.expiry,
    note: ask.note,
    keyProof: await signKeyProof(ask.claimKey, ask.chainId, vault, ask.buyer),
  }
}

/** The question a saved, half-made gift asks the server again: the same gift, word for word, with the same key. */
export function askOf(making: MakingGift, vault: Address): GiftAsk {
  return {
    chainId: making.chainId,
    stock: getAddress(making.stock),
    usdcIn: BigInt(making.usdcIn),
    buyer: getAddress(making.sender),
    people: making.people,
    claimKey: making.claimKey,
    vault,
    expiry: BigInt(making.expiry),
    note: making.note,
  }
}

/**
 * A gift's link on this page's own address, or null where the address is not one a link may be written for:
 * anything but https, or plain http on this machine during development.
 */
export function linkFor(origin: string, route: GiftRoute, claimKey: Hex): string | null {
  try {
    return giftLink(origin, route, claimKey)
  } catch {
    return null
  }
}
