# Moi architecture

This describes the first BNB Chain vault, which serves gifts made before 30 November 2026. New gifts: [chains/vault-core/ARCHITECTURE.md](../vault-core/ARCHITECTURE.md).

Moi lets someone give a friend a real tokenized share with a link. This page is the map: what runs
where, how one gift moves, and the exact calls the website makes.

## Deployed (BNB Smart Chain mainnet, chain id 56)

| Thing | Address |
|---|---|
| GiftVault | [0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C](https://bscscan.com/address/0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C) (source verified, immutable) |
| Owner (pause, token list, relayer) | 0x96E854aBDdc5C618ca843956d1303017b586aB75 |
| Relayer (submits claims, pays their gas) | 0x93596EBf4e4B3ACEAb8Af2B4FeA6157e3F7fb7A9 |
| Giftable stocks (bStocks) | AAPLB, NVDAB, TSLAB, MSFTB, AMZNB, GOOGLB, METAB, SPYB, QQQB (read live with `listedTokens()`) |

## 1. System overview

```mermaid
flowchart LR
  subgraph Sender
    W[Browser wallet] -->|buy, approve, createGift| WEB
    A[moi agent on the Binance Agentic Wallet] -->|baw swap, contract-call| CHAIN
  end
  subgraph Friend
    P[Claim page: Privy email or Google wallet]
  end
  WEB[Moi web app, Next.js] --> API[Moi API: /api/*]
  P --> API
  A -->|stock prices| API
  API -->|signed requests| BWA[Binance Web3 API: RWA Data, Trading, Transaction]
  API -->|claims only| REL[Relayer wallet]
  REL --> CHAIN
  API --> KV[(Upstash: claim records, locks, nonces, sender shares, rate limits)]
  W --> CHAIN[(BNB Smart Chain: GiftVault and bStock tokens)]
  BWA --> CHAIN
```

## 2. One gift, end to end

```mermaid
sequenceDiagram
  participant S as Sender
  participant M as Moi API
  participant B as Binance Web3 API
  participant V as GiftVault
  participant F as Friend
  S->>M: POST /api/quote (stock, dollars, wallet)
  M->>B: quote, approve and swap transactions, simulate
  M-->>S: checked transactions (simulated, exact approvals, no upstream gas)
  S->>V: approve, then createGift(token, amount, claimKey, expiry, sealedNote, keyProof)
  S->>F: the link /g/{id}#{claimKey}
  F->>M: GET /api/gift/{id}, then POST /api/claim (recipient, signature from the link key)
  M->>V: relayer calls claim(id, recipient, signature)
  V-->>F: the share arrives in the friend's wallet
```

## 3. Modules and what depends on what

```mermaid
flowchart TB
  web[apps/web: pages and the /api catch-all route] --> http[core/http.ts: one dispatcher, caps, rate limits]
  agent[chains/bnb/agent: moi CLI] --> create
  agent --> giftlib
  http --> quote[quote.ts] --> buy[buy.ts + checks.ts] --> api[web3api.ts]
  http --> claim[claim.ts] --> relayer[relayer.ts] --> vault[vault.ts + generated ABI]
  http --> judge[judge.ts + privy.ts] --> relayer
  http --> stocks[stocks.ts] --> api
  http --> status[status.ts] --> vault
  claim --> store[store.ts]
  judge --> store
  relayer --> store
  web --> giftlib[gift.ts: claim keys, links, signatures, sealed notes]
  web --> create[create.ts: approve and createGift calldata]
  vault --> sol[contracts/GiftVault.sol]
```

## 4. The interface the website uses

All endpoints answer JSON with `Cache-Control: no-store` (except the stock list, cached 30 s) and a
fixed error code on refusal; no upstream text ever reaches the browser.

| Endpoint | Body | Answer |
|---|---|---|
| `GET /api/stocks` | none | `{stocks: [{address, symbol, name, decimals, uiMultiplier, priceUsd, market: {open, reasonCode, reasonMsg, nextOpenTime}, logoUrl}], asOf}` |
| `POST /api/quote` | `{stock, usdAmount, wallet}` | `{ok, step: "approve", approveTx}` or `{ok, step: "swap", stock, usdAmount, swapTx, vaultApproveTx, expectedOut, minOut, priceUsd}`; transactions carry only to, data and value |
| `GET /api/gift/{id}` | none | `{ok, giftId, state, token, symbol, name, decimals, amountRaw, shares, expiry, claimKey, sealedNote, senderCompliant}` |
| `POST /api/wrap/{id}` | none | Retired: `410 {ok: false, error: "wrap_retired"}`, and no payment is taken. A gift opens without a wrap |
| `POST /api/claim` | `{giftId, recipient, signature, declaration: true}` | `{ok, txHash, reused}` |
| `POST /api/judge` | `{judgeCode, accessToken, recipient, walletProof, issuedAt, declaration: true}` | `{ok, giftId, txHash}` |

What the browser does itself, never the server:
- Sender: makes the claim key (`newClaimKey`), the key proof (`signKeyProof`), the sealed note
  (`sealNote`), and the approve and createGift transactions (`buildApproveVaultTx`,
  `buildCreateGiftTx`); reads the gift id from the receipt (`readGiftIdFromReceipt`); builds the link
  (`buildLink`).
- Friend: reads the key from the link fragment (`parseLink`), checks it matches the gift
  (`claimKeyMatches`), opens the note (`openNote`), signs the claim for their Privy wallet
  (`signClaim`), and shows "claimed" only after the receipt holds the GiftClaimed event.
- Judge: signs `judgeWalletMessage` with the Privy wallet and sends it with the Privy access token
  and the judge code.

## 5. Security model

The rules the code keeps are in [docs/security/threat-model.md](docs/security/threat-model.md)
(invariants C1 to C61, non-goals N1 to N9). In short: only the link's key can release a gift and only
to the recipient it signed for; only Moi's relayer submits claims; from expiry on, any wallet can return
unclaimed gifts to the sender, and nothing returns them by itself; nobody, the owner included, can move a gift; and the vault refuses to release
a gift whose sender the bStock's own compliance contract now refuses.
