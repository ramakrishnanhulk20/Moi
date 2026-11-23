// Not covered here: signature checks (test/recover-strict.test.ts) and whether the vault still answers the
// same today. The vectors were read from the live Base Sepolia vault by scripts/gen-vectors.ts, and
// prove-core-sepolia re-reads them live; this file only checks our digests against that snapshot, offline.
import { readFileSync } from 'node:fs'
import type { Address, Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { loadSepoliaDeployment } from '../src/deployment.ts'
import { approvalDigest, claimDigest, declineDigest, keyProofDigest, moiDomain } from '../src/eip712.ts'
import { vectorsPath, type Vectors } from '../scripts/gen-vectors.ts'

const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8')) as Vectors
const domain = moiDomain(vectors.chainId, vectors.vault)

describe('EIP-712 digests against the live vault', () => {
  it('come from the vault and chain in the deployment record', () => {
    const deployment = loadSepoliaDeployment()
    expect(vectors.chainId).toBe(deployment.chainId)
    expect(vectors.vault).toBe(deployment.vault)
    const total = vectors.keyProof.length + vectors.claim.length + vectors.decline.length + vectors.approval.length
    expect(total).toBe(16)
  })

  it.each(vectors.keyProof)('keyProofDigest($sender)', ({ sender, digest }) => {
    expect(keyProofDigest(domain, sender)).toBe(digest)
  })

  it.each(vectors.claim)('claimDigest($giftId, $recipient)', ({ giftId, recipient, digest }) => {
    expect(claimDigest(domain, BigInt(giftId), recipient)).toBe(digest)
  })

  it.each(vectors.decline)('declineDigest($giftId)', ({ giftId, digest }) => {
    expect(declineDigest(domain, BigInt(giftId))).toBe(digest)
  })

  it.each(vectors.approval)('approvalDigest($giftId, $recipient, $deadline)', ({ giftId, recipient, deadline, digest }) => {
    expect(approvalDigest(domain, BigInt(giftId), recipient, BigInt(deadline))).toBe(digest)
  })

  it('gives a different digest for another type, another vault or another chain (C15)', () => {
    const recipient: Address = '0x000000000000000000000000000000000000dEaD'
    const claim = claimDigest(domain, 1n, recipient)
    const otherVault = claimDigest(moiDomain(vectors.chainId, '0x0000000000000000000000000000000000000002'), 1n, recipient)
    const mainnet = claimDigest(moiDomain(8453, vectors.vault), 1n, recipient)
    const digests: Hex[] = [claim, otherVault, mainnet, approvalDigest(domain, 1n, recipient, 0n), declineDigest(domain, 1n)]
    expect(new Set(digests).size).toBe(digests.length)
  })
})
