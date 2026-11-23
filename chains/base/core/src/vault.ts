import type { Address, Hex } from 'viem'
import { b20FactoryAbi } from './abi/b20.ts'
import { giftVaultAbi } from './abi/giftVault.ts'
import { B20_FACTORY_ADDRESS } from './b20.ts'
import type { ChainReader } from './chain.ts'

/** GiftVault.State, in declaration order. */
export const GiftState = { None: 0, Open: 1, Claimed: 2, Declined: 3, Closed: 4, Refunded: 5 } as const

export type Gift = Readonly<{
  token: Address
  sender: Address
  claimKey: Address
  gateToken: Address
  amountPerSlot: bigint
  gateMin: bigint
  opensAt: bigint
  expiry: bigint
  slots: number
  claimed: number
  state: number
  sealedNote: Hex
}>

/** The vault's record for `giftId` at the latest block. An id never created comes back with state None. */
export async function readGift(client: ChainReader, vault: Address, giftId: bigint): Promise<Gift> {
  const gift = await client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'getGift', args: [giftId] })
  return {
    token: gift.token,
    sender: gift.sender,
    claimKey: gift.claimKey,
    gateToken: gift.gateToken,
    amountPerSlot: gift.amountPerSlot,
    gateMin: gift.gateMin,
    opensAt: gift.opensAt,
    expiry: gift.expiry,
    slots: gift.slots,
    claimed: gift.claimed,
    state: gift.state,
    sealedNote: gift.sealedNote,
  }
}

/** The approver whose signature the vault accepts at the latest block, after any scheduled change. */
export async function readApprover(client: ChainReader, vault: Address): Promise<Address> {
  return client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'approver' })
}

export async function readHasClaimed(
  client: ChainReader,
  vault: Address,
  giftId: bigint,
  recipient: Address,
): Promise<boolean> {
  return client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'hasClaimed', args: [giftId, recipient] })
}

/**
 * Whether Base's B20 factory says `address` is a token it created (C9). A payout to another token's address
 * succeeds on chain and strands the stock there, and the address prefix alone would also match ordinary
 * accounts, so the factory decides.
 */
export async function isLiveB20(client: ChainReader, address: Address): Promise<boolean> {
  return client.readContract({
    address: B20_FACTORY_ADDRESS,
    abi: b20FactoryAbi,
    functionName: 'isB20Initialized',
    args: [address],
  })
}
