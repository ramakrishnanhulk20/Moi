# Moi architecture

This page is the map of Moi: what each part does, how one gift moves, and the exact reads and writes the site makes on each chain. Since 30 November 2026 every new gift goes into a new vault on its chain, and Moi's first vaults keep serving the gifts made before then. Sections 1 to 4 describe the product as it runs today. Section 5 keeps the first vaults' detail. Deeper write-ups: [chains/vault-core/ARCHITECTURE.md](chains/vault-core/ARCHITECTURE.md) for the new vaults, and [chains/base/ARCHITECTURE.md](chains/base/ARCHITECTURE.md) and [chains/bnb/ARCHITECTURE.md](chains/bnb/ARCHITECTURE.md) for the first ones. The [README](README.md) has the addresses, the live proof transactions and the commands.

## 1. What each part does

| Part | Where | What it does |
|---|---|---|
| The site | `apps/web` | One Next.js app for both chains. Pages: the landing page, `/send`, `/open`, `/g/{chain}/{vault}/{id}` for a gift in a new vault and `/g/{chain}/{id}` for a gift in a first vault, `/sent` for Your gifts, `/proof`, and `/docs`. It also holds every API route. A new-vault gift page reads the chain straight from the browser, so it tells the truth even if Moi's server is down. |
| The new vaults | `chains/vault-core`, `chains/base/contracts`, `chains/bnb/contracts` | `GiftEscrow.sol`, the shared rules, and on top of it `B20GiftVault.sol` on Base (Solidity 0.8.30) and `BStockGiftVault.sol` on BNB Chain (Solidity 0.8.28). Each buys the gift's stock with the payer's stablecoin and records the gift in one call, holds the shares of every gift, one record per gift or drop, and releases them by fixed rules. Immutable. |
| Shared new-vault code | `chains/escrow/core` | TypeScript, with no chain of its own. The claim gate, the approver's claim approval with its epoch, the purchase OK, the payer proof, the vault registry, gift links, the hand-back and the refund keeper. Each chain plugs in through an adapter. |
| New-vault route wiring | `apps/web/src/server/escrow` | Builds each chain's new-vault routes after their boot checks, holds the purchase routes, the stock list for BNB Chain, the purchase alarm and the log of every purchase OK Moi signs. |
| Base server code | `chains/base/core` | TypeScript. For the new vault, under `src/escrow`: the adapter, the quote on the listed Aero pool, the purchase calls, the relayer and the keeper. Shared by both chains: the store, the rate limits, the Privy sign-in check, the Chainlink price reads and the Builder Code. For the first vault: pricing, the claim gate and the send. Also the browser-only code for notes. |
| BNB Chain server code | `chains/bnb/core` | TypeScript. For the new vault, under `src/escrow`: the adapter, the route quote from Binance's Web3 API, the route check that decodes every byte, the private send through 48 Club, the relayer and the keeper. For the first vault: the quote, the swap trial run, the claim relayer, and the browser flows for its gifts. |
| Sender agent | `chains/bnb/agent` | `moi`, a command line tool that drives the Binance Agentic Wallet to buy a bStock and lock it as a gift in the first BNB Chain vault. |
| The servers | `apps/web/src/app/api` | New-vault routes live under `/api/base` and `/api/bnb`. The first Base vault's routes live under `/api/base`, and a claim, a hand-back or a wallet challenge whose body names a `vault` goes to the new vault instead. The first BNB Chain vault's routes have no chain word in the path, because links and tools already out in the world call them, and one catch-all route file serves every path under `/api` that no other file claims. Every route is a few lines that read the request and call one function. |
| The relayers | One wallet per chain | A wallet Moi runs to send transactions and pay their fee, so the friend pays nothing. It sends relayed purchases, claims, hand-backs and refunds for both vaults on its chain, under a gas price ceiling and a daily spending cap. On BNB Chain it sends every purchase privately through 48 Club. The first BNB Chain vault accepts a claim only from this address. |
| The approvers | One key per new vault, and one for the first Base vault | Each new vault has its own approver key. It signs Moi's OK for every purchase and the approval every opening needs, for the vault's current approval epoch, and holds no money. The first Base vault has its own approver for its claims. The server refuses to serve a vault whose approver key, setting, deploy record and on-chain `approver()` disagree, or where one key does two jobs. |
| The daily jobs | `apps/web/src/app/api/base/keeper`, `apps/web/src/app/api/bnb/keeper` | Called once a day by Vercel's schedule, Base at 03:00 UTC and BNB Chain at 03:10 UTC. Each returns expired gifts worth at least 50 cents a person to their senders through the relayer, the Base job for both Base vaults, and then runs the purchase alarm on its chain's new vault. |
| The purchase alarm | `apps/web/src/server/escrow/purchaseAlarm.ts` | Reads every purchase a new vault recorded and holds each to Moi's log of signed OKs. A purchase Moi never signed raises the alarm: Moi then signs no purchase OK and no claim approval on that vault until a person clears it, and the daily job fails loudly. |
| The store | Upstash Redis | One database for both chains, with every key naming its chain and its vault. It holds claim reservations, locks, relayer nonces, daily spend, rate limits, payer proofs, the log of purchase OKs, the BNB route bytes for 15 minutes, the alarm and its cursor, and the proof count's scan position. |
| Sign-in | Privy | Email or Google. Privy makes the friend's wallet. Moi's server checks the sign-in itself against Privy's public keys. Moi does not hold the wallet's keys. |
| The proof count | `apps/web/src/server/proofCount.ts` | Reads every vault's `GiftClaimed` events and the vaults' holdings, and leaves out the wallets listed in `chains/team-wallets.json`. |

## 2. Diagrams

One gift in a new vault, from the sender's click to the friend's wallet. It is the same on both chains, and the [how a gift works](apps/web/content/docs/how-a-gift-works.mdx) page names where they differ.

```mermaid
sequenceDiagram
  autonumber
  participant S as Sender
  participant P as Moi page
  participant W as Sender wallet
  participant M as Moi server
  participant R as Moi relayer
  participant V as New vault
  participant F as Friend
  S->>P: Pick chain, stock, amount, people, note and wait
  P->>M: Ask the price, with no wallet
  M-->>P: At least N shares a person
  P->>P: Make a one-time gift key and save it in this browser
  Note over P: The private half of the key never leaves this browser
  P->>W: Ask for a free signature that proves the wallet
  W-->>P: The wallet proof
  P->>M: Ask for the order, with the proof
  M->>M: Price again, check against Chainlink, sign the purchase OK
  M-->>P: The order and the signed OK
  P->>P: Check the order against what the sender chose
  alt Base, the wallet pays its own fee
    P->>W: Ask for the payment
    W->>V: Pay and buy in one call
  else Base or BNB Chain, Moi sends
    P->>W: Ask for a free payment signature
    W-->>P: The signed payment
    P->>M: Hand over the signed purchase
    M->>R: Send it, privately on BNB Chain
    R->>V: Pay and buy in one call
  end
  V->>V: Buy the stock, check the minimum, record the gift
  P->>V: Read the gift back, then show the link
  S->>F: Send the link
  F->>P: Open the link, sign in with email or Google
  P->>M: Claim request, signed with the gift key
  M->>M: Check place, sign-in, value, one share a person
  M->>R: Send the claim with the approval
  R->>V: Claim
  V-->>F: The shares arrive in the friend wallet
  P->>V: Read the opened event, then say it is yours
```

How the parts fit. The two chains share one store, and every key in it names its chain and its vault, so no two vaults touch each other's keys.

```mermaid
flowchart LR
  subgraph browser["In the browser"]
    sender["Sender: send page and own wallet"]
    friend["Friend: gift page and sign-in"]
  end
  subgraph app["Moi site, one Next.js app"]
    buyRoutes["Purchase routes: price, wallet proof, order, relay"]
    gateRoutes["Claim gate: claim, hand-back, wallet challenge"]
    escrowCode["Shared new-vault code: chains/escrow/core"]
    baseJob["Daily job 03:00 UTC on Base: refunds, then the purchase alarm"]
    bnbJob["Daily job 03:10 UTC on BNB Chain: refunds, then the purchase alarm"]
  end
  store[("Shared store: limits, claim records, purchase OK log, alarm")]
  privy["Privy: sign-in and the friend wallet"]
  subgraph onBase["Base"]
    baseVault["B20GiftVault"]
    aero["Aero pool and router"]
    feeds["Chainlink price feeds"]
    baseRelayer["Moi relayer, Base"]
  end
  subgraph onBnb["BNB Chain"]
    bnbVault["BStockGiftVault"]
    trader["Binance trading contract"]
    binance["Binance Web3 API: route bytes"]
    bnbRelayer["Moi relayer, BNB Chain"]
    club["48 Club private send"]
  end
  sender -->|"ask the price, prove the wallet, get the order"| buyRoutes
  sender -->|"signed payment"| buyRoutes
  sender -->|"Base only: pay and buy in one call"| baseVault
  friend -->|"claim signed with the gift key"| gateRoutes
  friend <-->|"email code or Google"| privy
  buyRoutes --> escrowCode
  gateRoutes --> escrowCode
  escrowCode <--> store
  buyRoutes -->|"second price"| feeds
  buyRoutes -->|"route bytes"| binance
  buyRoutes -->|"signed purchase"| baseRelayer
  buyRoutes -->|"signed purchase"| bnbRelayer
  gateRoutes -->|"approved claim, hand-back"| baseRelayer
  gateRoutes -->|"approved claim, hand-back"| bnbRelayer
  baseRelayer --> baseVault
  bnbRelayer -->|"purchases, privately"| club
  club --> bnbVault
  bnbRelayer -->|"claims, hand-backs, refunds"| bnbVault
  baseVault -->|"swap"| aero
  bnbVault -->|"trade"| trader
  baseJob --> baseRelayer
  bnbJob --> bnbRelayer
  baseJob -.->|"read every purchase"| baseVault
  bnbJob -.->|"read every purchase"| bnbVault
  friend -.->|"reads the gift"| baseVault
  friend -.->|"reads the gift"| bnbVault
```

The code, as packages. An arrow means a part imports and runs code from the next. The contracts at the foot share `GiftEscrow`.

```mermaid
flowchart TB
  web["apps/web: pages and API routes"]
  wiring["apps/web/src/server/escrow: route wiring, boot checks, purchase alarm"]
  escrow["chains/escrow/core: claim gate, approver, purchase OK, payer proof, links, keeper"]
  baseEsc["chains/base/core escrow: Base adapter, quote, purchase calls, relayer, keeper"]
  bnbEsc["chains/bnb/core escrow: BNB adapter, route quote and check, private send, relayer, keeper"]
  baseCore["chains/base/core: store, rate limits, sign-in, price feeds, Builder Code, first-vault code"]
  bnbCore["chains/bnb/core: Binance Web3 API client, stock list, first-vault code"]
  vaultCore["chains/vault-core: GiftEscrow.sol"]
  baseVault["chains/base/contracts: B20GiftVault.sol"]
  bnbVault["chains/bnb/contracts: BStockGiftVault.sol"]
  web --> wiring
  web --> escrow
  web --> baseCore
  web --> bnbCore
  wiring --> escrow
  wiring --> baseEsc
  wiring --> bnbEsc
  wiring --> baseCore
  baseEsc --> escrow
  bnbEsc --> escrow
  baseEsc --> baseCore
  bnbEsc --> baseCore
  bnbEsc --> bnbCore
  baseVault --> vaultCore
  bnbVault --> vaultCore
```

## 3. The new vaults

| Chain | Vault | Address | Deployed |
|---|---|---|---|
| Base (8453) | `B20GiftVault` | `0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265` | 28 November 2026, block 63365868 |
| BNB Chain (56) | `BStockGiftVault` | `0x550B6Daa1559D044440dCb64403047698B7fDB37` | 28 November 2026, block 136219175 |

Both match their source exactly on Sourcify and have held real gifts since 30 November 2026. Both are `Ownable2Step`, `Pausable`, `ReentrancyGuardTransient` and `EIP712` from OpenZeppelin, have no upgrade path, and `renounceOwnership()` always reverts. They sign under one EIP-712 domain: name `Moi`, version `3`, the chain id and the vault's address. Gift states are 0 None, 1 Open, 2 Claimed, 3 Declined, 4 TakenBack, 5 Closed and 6 Refunded. Neither takes a gift that would expire after 30 June 2027, 23:59:59 UTC.

```solidity
struct GiftTerms { address token; uint32 slots; uint64 opensAt; uint64 expiry; address gateToken; uint256 gateMin; address claimKey; }
struct Buy { address payer; uint256 amountIn; uint256 minStockOut; uint64 deadline; }

// B20GiftVault on Base
function buyAndGift(GiftTerms calldata t, bytes calldata note, bytes calldata keyProof, Buy calldata b, bytes calldata payment, bytes calldata serverOk) external returns (uint256 giftId)
// BStockGiftVault on BNB Chain
function buyAndGift(GiftTerms calldata t, bytes calldata note, bytes calldata keyProof, Buy calldata b, bytes calldata routerCallData, bytes calldata payment, bytes calldata serverOk) external returns (uint256 giftId)

// GiftEscrow, on both
function createGift(GiftTerms calldata t, bytes calldata note, bytes calldata keyProof, uint256 amountPerSlot) external returns (uint256 giftId)
function claim(uint256 giftId, address recipient, bytes calldata keySignature, bytes calldata approverSignature, uint64 deadline) external
function decline(uint256 giftId, bytes calldata keySignature) external
function takeBack(uint256 giftId) external
function close(uint256 giftId) external
function refund(uint256 giftId) external
```

`buyAndGift` and `createGift` stop while the vault is paused. `claim` stops only while the approver is stopped. `decline`, `takeBack`, `close` and `refund` never stop. The owner's powers: list and delist stocks, pause and unpause new gifts and purchases, stop the approver, schedule a new approver 48 hours ahead or cancel that, rescue only what the vault holds above what open gifts owe, and hand over ownership in two steps.

The signed messages are `KeyProof(address sender)`, `Claim(uint256 giftId,address recipient)` and `Decline(uint256 giftId)`, by the gift's key in the browser, and `Approval(uint256 giftId,address recipient,uint64 deadline,uint64 epoch)` and `ServerOk(address sender,bytes32 terms,uint256 amountIn,uint256 minStockOut,bytes32 route,uint64 deadline)`, by the approver on the server. Every function, read, event, error and limit is in [chains/vault-core/ARCHITECTURE.md](chains/vault-core/ARCHITECTURE.md). The ABIs are generated from the compiled contracts and checked by a test: `b20GiftVaultAbi` in `chains/base/core/src/escrow/abi.ts` and `bStockGiftVaultAbi` in `chains/bnb/core/src/escrow/abi.ts`.

## 4. The reads and writes the site makes

Three rules hold on both chains and in every vault. Every write to a chain comes from the sender's own wallet or from Moi's relayer. The friend's page writes nothing: it signs a claim with the link's key and asks the relayer to send it. Everything the page shows about a gift is read from the vault, never from a server's word alone. The gift's key never leaves the browser: only signatures made with it go to a server.

### 4.1 The new vaults (Base 8453 and BNB Chain 56)

The browser reads each chain through Moi's own reader for it, with the vault's generated ABI.

Reads on the send page, `/send`:

| Read | Why |
|---|---|
| `GET /api/base/stocks` or `GET /api/bnb/stocks` | The stocks with prices. On BNB Chain only the seven Moi buys are offered. |
| `POST /api/base/buy-price` or `POST /api/bnb/buy-price` | The price before any wallet opens. The page shows 98 percent of it, shared among the people, as "at least" a number of shares. |
| USDC or USDT `balanceOf(wallet)` | Whether the wallet holds the gift's amount. Nothing is asked of the wallet before this passes. |
| On Base, the wallet's capabilities, ETH balance and whether a smart wallet is set up on the chain, and `GET /api/base/paymaster` | Which way the payment goes: one batch from the wallet, a free USDC signature that Moi sends, or two transactions. |
| On BNB Chain, USDT `allowance(wallet, Permit2)` | Whether the exact approval to Permit2 comes first. |
| Chain time and the vault's `nextGiftId()` before the key is saved | The gift's expiry is set from the chain's clock, and the key is saved before any prompt. |
| `POST .../buy-challenge`, then `POST .../buy-quote` | The payer proof to sign, then Moi's order and signed OK. The page checks every field of the order against what the sender chose, and refuses an order whose own minimum would give each person less than the figure shown. |
| The receipt of the purchase, and `getGift(giftId)` | The link is shown only when the receipt holds this vault's `GiftCreated` and `GiftBought` for this payer, key and token, and the gift reads back open. |
| After a stopped send: `keyUsed(keyAddress)` and the vault's gifts | Turns a saved key back into its gift, or lets it go once its deadline has passed and the chain says it was never used. |

Writes by the sender's own wallet:

1. Base, batch path: `approve(vault, amountIn)` on USDC, then `buyAndGift(t, note, keyProof, b, 0x, serverOk)` on the vault, as one atomic `wallet_sendCalls`, ending with Moi's Builder Code. A passkey wallet's batch can carry Moi's paymaster URL. A wallet that cannot batch and is not yet set up on the chain sends the same two calls as two transactions.
2. Base, signed path: the wallet signs USDC's `ReceiveWithAuthorization` for exactly `amountIn` to the vault, with the nonce the vault derives from the terms, the minimum, the pool route and the deadline, and the page posts it to `POST /api/base/buy-relay`.
3. BNB Chain, always: `approve(Permit2, amountIn)` on USDT for exactly this gift when the allowance is short, then a Permit2 signature with a witness of the terms, the minimum, the route and the deadline, posted to `POST /api/bnb/buy-relay`.

Taking a gift back, from `/sent` or the gift page: `takeBack(giftId)` or `close(giftId)` by the sender's wallet, `refund(giftId)` by any wallet once the gift has run out, or `POST /api/{chain}/decline` with the key's signature over `Decline(giftId)` to have Moi's relayer hand it back. Every Base call the page builds ends with Moi's Builder Code.

Writes by the friend: none. The page signs `Claim(giftId, recipient)` with the link's key, posts `{ chainId, vault, giftId, recipient, keySignature, identityToken, declarationHash, path: "relayer" }` to `POST /api/base/claim` or `POST /api/bnb/claim`, and Moi's relayer sends `claim(giftId, recipient, keySignature, approverSignature, deadline)`. The page says "It's yours." only on the vault's `GiftClaimed` for this gift and this recipient.

What the server reads and writes for the browser (route bodies and codes are on the [API page](apps/web/content/docs/api.mdx)):

| Route | Reads | Writes |
|---|---|---|
| `POST .../buy-price` | The quote at the latest block: on Base Aero's quoter on the listed pool, on BNB Chain Binance's route for the vault | Nothing. Counts the request against a rate limit |
| `POST .../buy-challenge` | Nothing on the chain | A one-time payer proof under the buy session |
| `POST .../buy-quote` | The payer's balance, the key proof, whether the key was used, the quote, the Chainlink price on Base at the same block, the venue against its last review, the approver state, the token watch, the alarm | The approver signs the purchase OK, logged in the store before it leaves. On BNB Chain the route bytes are stored for 15 minutes |
| `POST .../buy-relay` | The log of OKs, the route bytes on BNB Chain, a simulation at the latest block | The relayer sends `buyAndGift`, on BNB Chain through 48 Club only, and waits for the receipt |
| `POST .../claim` | Privy's public keys, the store, the gift and key signature, the gift's value at creation, the vault's approver state and epoch, the token's rules, the alarm | Signs the approval, records it in the store before it leaves, then the relayer sends `claim` and waits for its receipt |
| `POST .../decline` | The gift, the key signature, the gift's value at creation | The relayer sends `decline` |
| `GET /api/base/keeper`, `GET /api/bnb/keeper`, daily | Expired gifts and what each was worth when made, then every `GiftCreated` since the alarm's cursor, each purchase's receipt and the vault's gift counter | The relayer sends `refund`, up to 50 a run on Base and 20 on BNB Chain. A purchase with no logged OK raises the alarm |
| `GET /api/proof`, `GET /api/proof/details` | `GiftClaimed` events of every vault from its deploy block, and each listed token's `balanceOf(vault)` against `liabilities(token)` at one block | Moves the scan position in the store |

## 5. The first vaults

The first vaults keep serving every gift made in them before 30 November 2026, and every link to such a gift keeps working. The send page makes no new gifts in them: it uses the send reads and writes below only to finish a gift a browser had started there.

### 5.1 The first vaults' contracts

Each first vault is OpenZeppelin-based, has no upgrade path, and `renounceOwnership()` always reverts. Gift states on Base are 0 None, 1 Open, 2 Claimed, 3 Declined, 4 Closed and 5 Refunded. On BNB Chain they are 0 None, 1 Open, 2 Claimed and 3 Refunded. Both vaults sign under the EIP-712 domain name `Moi`, with version `2` on Base and `1` on BNB Chain, plus the chain id and the vault's address.

#### First Base vault

Address `0xf97e6c5e16233092a566a619c5e74F2303139C74`. Source: `chains/base/contracts/src/GiftVault.sol`. The vault is `Ownable2Step`, `Pausable`, `ReentrancyGuardTransient` and `EIP712`. It holds up to 32 listed tokens, 1 to 500 slots a gift, a claim window of at least one hour, a lifetime of at most 90 days, a note of at most 512 bytes, and an approval deadline at most 10 minutes ahead. `createGift` and `claim` stop while the vault is paused. `decline`, `close` and `refund` never do.

```solidity
struct CreateParams {
    address token;
    uint256 amountPerSlot;
    uint32 slots;
    address claimKey;
    uint64 opensAt;
    uint64 expiry;
    address gateToken;
    uint256 gateMin;
    bytes sealedNote;
}

function createGift(CreateParams calldata p, bytes calldata keyProof) external returns (uint256 giftId)
function claim(uint256 giftId, address recipient, bytes calldata keySignature, uint64 approvalDeadline, bytes calldata approval) external
function decline(uint256 giftId, bytes calldata keySignature) external
function close(uint256 giftId) external
function refund(uint256 giftId) external
```

The four signed messages are `KeyProof(address sender)`, `Claim(uint256 giftId,address recipient)`, `Decline(uint256 giftId)` and `Approval(uint256 giftId,address recipient,uint64 deadline)`. The gift's key signs the first three, in the browser. The approver signs the fourth, on the server.

```solidity
event GiftCreated(uint256 indexed giftId, address indexed token, address indexed sender, address claimKey, uint256 amountPerSlot, uint32 slots, uint64 opensAt, uint64 expiry, address gateToken, uint256 gateMin)
event GiftClaimed(uint256 indexed giftId, address indexed recipient, address submitter, uint256 amount, uint32 claimedSoFar)
event GiftDeclined(uint256 indexed giftId, address indexed sender, uint256 amount)
event DropClosed(uint256 indexed giftId, address indexed sender, uint256 amount, uint32 unclaimedSlots)
event GiftRefunded(uint256 indexed giftId, address indexed sender, uint256 amount, uint32 unclaimedSlots)
event TokenListed(address indexed token, bool listed)
event ApproverScheduled(address indexed current, address indexed next, uint64 effectiveAt)
event ApproverChangeCancelled(address indexed cancelled)
event SurplusRescued(address indexed token, address indexed to, uint256 amount)
```

#### First BNB Chain vault

Address `0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C`. Source: `chains/bnb/contracts/src/GiftVault.sol`. It holds up to 32 listed tokens, a lifetime from 1 hour to 90 days and a note of at most 512 bytes. Gift numbers start at 1. `claim` is for the relayer address only, and stops while the vault is paused. `refund` never stops. A claim works strictly before the expiry and a refund from the expiry on.

```solidity
struct Gift {
    address token;
    address sender;
    address claimKey;
    uint64 expiry;
    State state;
    uint256 amount;
    bytes sealedNote;
}

constructor(address initialOwner, address initialRelayer, address[] memory initialTokens)

function createGift(address token, uint256 amount, address claimKey, uint64 expiry, bytes calldata sealedNote, bytes calldata keyProof) external returns (uint256 giftId)
function claim(uint256 giftId, address recipient, bytes calldata signature) external
function refund(uint256 giftId) external
```

The two signed messages are `Claim(uint256 giftId,address recipient)`, signed by the gift's key, and `RegisterGift(address sender)`, the key proof that `createGift` checks.

```solidity
event GiftCreated(uint256 indexed giftId, address indexed token, address indexed sender, address claimKey, uint256 amount, uint64 expiry)
event GiftClaimed(uint256 indexed giftId, address indexed recipient, uint256 amount)
event GiftRefunded(uint256 indexed giftId, address indexed sender, uint256 amount)
event TokenListed(address indexed token, bool listed)
event RelayerSet(address indexed previousRelayer, address indexed newRelayer)
event SurplusRescued(address indexed token, address indexed to, uint256 amount)
```

The ABIs are generated from the compiled contracts and imported, never typed by hand: `giftVaultAbi` in `chains/base/core/src/abi/giftVault.ts` (`npm run gen:abi` in `chains/base/core`) and `chains/bnb/core/src/generated/giftVaultAbi.ts`.

### 5.2 The reads and writes for gifts in the first vaults

The three rules of section 4 hold here too.

#### Base, first vault (chain ids 8453 and 84532)

The browser reads the chain straight from a public node with the vault's ABI (`apps/web/src/lib/giftRead.ts`, `sendChain.ts`, `sentRead.ts`).

Reads on a gift page, `/g/base/{id}` or `/g/base-sepolia/{id}`:

| Read | Why |
|---|---|
| `getBlock('latest')` | The chain's own clock is the block's timestamp. The page decides whether a gift has run out by it, never by the device's clock. |
| `getGift(giftId)` on the vault | Status, sender, key address, times, slots and sealed note. The key address must equal the address of the key in the link before the page signs anything. |
| One multicall at that block: `slotsLeft(giftId)`, `giftSharesPerSlot(giftId)`, `senderAllowed(giftId)` on the vault, and `name()`, `symbol()`, `decimals()` on the gift's token | Slots left, the share count as the token itself counts it, whether the token has since blocked the sender, and the token's text. |
| `waitForTransactionReceipt` after a relayed claim, then a search of its logs for `GiftClaimed` from the vault with this gift and this recipient | The page says "It's yours." only on that event. |

Reads the send page made for a gift in this vault, and makes now only to finish one:

| Read | Why |
|---|---|
| `GET /api/base/stocks` | The ten stocks with prices from Chainlink feeds. |
| `GET /api/base/paymaster?sender=<address>` | Whether Moi will pay a passkey wallet's network fee today. |
| `wallet_getCapabilities` on the sender's wallet | Whether it can send the four calls as one all-or-nothing batch. |
| USDC `balanceOf(wallet)` every 6 seconds, for a new passkey wallet | Ticks off "add USDC" when the money arrives. |
| `nextGiftId()` and `getBlock('latest')` before the wallet is asked | The first gift number the sender's gift can take, and the chain's time. |
| `toUIAmount(amount)` on the stock token | The exact share count to show. |
| Stock `balanceOf(buyer)` on the plain wallet path | Checks the purchase landed before the last two calls. |
| `waitForTransactionReceipt` for each call, up to 120 seconds, or `waitForCallsStatus` for a batch | Mined, undone, or not seen. |
| `getGift(id)` from the id in the `GiftCreated` log, else `claimKeyUsed(keyAddress)`, `nextGiftId()` and `getGift` in pages of 100, newest first, up to 2,000 gifts | Reads the new gift back, open, with this key and this sender. The link is shown only after this. |
| An `eth_call` of a failed call at the block it failed in | The name of the vault's own error, so the page uses its own words. |

Reads on Your gifts, `/sent`: one multicall at one block of `getGift(id)` and `giftSharesPerSlot(id)` for each saved gift, then `decimals()` for each token.

Writes by the sender's own wallet, from `POST /api/base/send`'s four calls, in this order and exactly as handed over, each ending with Moi's Builder Code:

1. `approve` on USDC, allowing Aero's swap router the USDC amount.
2. The swap on Aero's router `0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418`, paying the stock to the sender's own wallet.
3. `approve` on the stock token, allowing the vault exactly the gift's total.
4. `createGift((address token, uint256 amountPerSlot, uint32 slots, address claimKey, uint64 opensAt, uint64 expiry, address gateToken, uint256 gateMin, bytes sealedNote) p, bytes keyProof)` on the vault.

A wallet that reports it can batch sends all four with `wallet_sendCalls` and `atomicRequired` set, once. A passkey wallet's batch carries a `paymasterService` URL when Moi will pay the fee. Any other wallet sends four transactions. After the swap lands, the page asks `POST /api/base/send` again with the same body and sends calls 3 and 4 from that fresh answer only, because the swap's 300-second limit does not bind `createGift`.

Taking a gift back, from `/sent`: `close(giftId)` by a drop's sender, `refund(giftId)` by any wallet once the gift has run out, and `decline(giftId, keySignature)` by the sender's wallet when Moi does not pay the fee, or `POST /api/base/decline` to have Moi's relayer send it.

Writes by the friend: none. The page signs `Claim(giftId, recipient)` with the link's key, posts `{ chainId, giftId, recipient, keySignature, identityToken, declarationHash, path: "relayer" }` to `POST /api/base/claim`, and Moi's relayer sends (the route also has a `"wallet"` path, where the friend's own wallet sends the claim, which Moi's own page does not use) `claim(uint256 giftId, address recipient, bytes keySignature, uint64 approvalDeadline, bytes approval)`.

What the server reads and writes for the browser (`chains/base/core`; the exact signatures and codes are in [chains/base/ARCHITECTURE.md](chains/base/ARCHITECTURE.md) sections 5.3 and 5.4):

| Route | Reads | Writes |
|---|---|---|
| `POST /api/base/send` | A quote on the pinned Aero pool, the Chainlink price and its age, the token's rules, then a simulation of all four calls in one block | Nothing on the chain. Counts the request against a rate limit in the store |
| `POST /api/base/claim` | Privy's public keys, the store, the recipient's Coinbase country stamp, the vault's pause state, gift, key signature and holder gate, the token's policies, the vault's reserve | Signs the approval, records it in the store before it leaves, then the relayer sends the `claim` and waits for its receipt, up to two minutes |
| `POST /api/base/decline` | The gift and the key signature | The relayer sends `decline` |
| `GET /api/base/keeper`, daily | Gifts in the first vault that have run out, and what each was worth when it was made | The relayer sends `refund` for up to 50 a run, before the new vault's part of the same job |
| `GET /api/proof`, `GET /api/proof/details` | `GiftClaimed` events from each vault's deploy block to 10 blocks behind the newest, and for each listed token `balanceOf(vault)` against `liabilities(token)` at one block | Moves the scan position in the store |

#### BNB Chain, first vault (chain id 56)

The browser reads the chain from `https://bsc-dataseed.bnbchain.org` (`apps/web/src/lib/bnbChain.ts`).

Reads on a gift page, `/g/bnb/{id}`:

| Read | Why |
|---|---|
| `GET /api/gift/{id}` | The server reads the vault's `getGift`, the token's name, symbol and decimals and `senderIsCompliant(giftId)`. The page shows the gift only if the key in the link produces the key address the vault stores for it. |
| `waitForTransactionReceipt` after a claim, up to 2 minutes, then a search of its logs for `GiftClaimed` from the vault with this gift and this recipient | The page says "It's yours." only on that event. |

Reads the send page made for a gift in this vault, and makes now only to finish one:

| Read | Why |
|---|---|
| `GET /api/stocks` | The nine bStocks, exactly the vault's `listedTokens()`, with Binance prices and market status. |
| A check that the node answers as chain 56, USDT `balanceOf(wallet)` and the wallet's BNB balance | The wallet needs the USDT for the gift and about 0.0005 BNB for the fee. Nothing is asked of it before this passes. |
| `listedTokens()` on the vault, `name()`, `symbol()` and `decimals()` on USDT and on the stock | The stock must be on the vault's list. |
| USDT `allowance(wallet, router)` and stock `balanceOf(wallet)` | Whether a USDT approval is needed, and whether the one-confirmation path may run. It runs only when the wallet holds none of that stock. |
| `POST /api/quote` with `{ stock, usdAmount, wallet }`, and `batch: true` on the one-confirmation path | A checked swap, or the approval it needs first. |
| `wallet_getCapabilities(address, ['0x38'])` on the sender's wallet | Whether it can batch atomically on BNB Chain. |
| `eth_simulateV1` of the whole call list, from the sender, on the node | The trial run. The batch must show the wallet paying exactly the USDT, gaining at least the minimum of the stock, and one `GiftCreated` from the vault. |
| `wallet_getCallsStatus` every 1.5 seconds for up to 2 minutes, then the receipt and `getGift(giftId)` | The link is shown only when the vault's record is open, from this wallet, in this stock, under this key, for exactly the gift's amount. |
| On separate steps, a receipt for each transaction compared with the chain's own copy, the stock `balanceOf(wallet)` at the swap's block, `getBlock('latest')` for the expiry, and `getGift(giftId)` | The same read-back, one step at a time. |
| After a stopped send: `claimKeyUsed(keyAddress)`, `nextGiftId()`, then `getGift` in pages of 100 over the newest 1,000 gifts | Turns the saved key back into its gift, or lets it go once the chain says it was never used. |

Reads on Your gifts, `/sent`: one multicall at one block of `getGift(id)` for each saved gift.

Writes by the sender's own wallet, on the one-confirmation path as one `wallet_sendCalls` with `version` `2.0.0`, `chainId` `0x38`, `atomicRequired` true and `value` `0x0` on every call, with no gas figure and no paymaster. On separate steps, as up to four transactions, each confirmed:

1. `approve` on USDT, allowing the pinned router `0xB44446b0c8E56988c34f7Ff73Ae904982b5FdDA5` exactly the amount. Skipped when the allowance already covers it.
2. The swap on that router, from the `swapTx` of `POST /api/quote`, with a minimum out exactly 1 percent under the quote.
3. `approve` on the stock token, allowing the vault the gift's amount, rounded up to 4 decimal places on separate steps.
4. `createGift(address token, uint256 amount, address claimKey, uint64 expiry, bytes sealedNote, bytes keyProof)` on the vault. The page builds calls 3 and 4 itself, never from a server's reply.

Taking a gift back, from `/sent`: `refund(giftId)` by the sender's wallet, or any wallet, once the gift has run out.

Writes by the friend: none. The page signs `Claim(giftId, recipient)` with the link's key, posts `{ giftId, recipient, signature, declaration: true }` to `POST /api/claim`, and Moi's relayer sends `claim(uint256 giftId, address recipient, bytes signature)`.

What the server reads and writes for the browser (`chains/bnb/core`; the endpoint bodies and answers are in [chains/bnb/ARCHITECTURE.md](chains/bnb/ARCHITECTURE.md) section 4):

| Route | Reads | Writes |
|---|---|---|
| `GET /api/stocks` | The vault's `listedTokens()`, and Binance RWA Data for prices and market status | Nothing |
| `POST /api/quote` | Binance Trading for the quote, the approval and the swap, and Binance Transaction simulate for the trial run | Nothing on the chain. Moi does not use Binance's broadcast endpoint |
| `GET /api/gift/{id}` | The vault's `getGift` and `senderIsCompliant`, and the token's metadata | Nothing |
| `POST /api/claim` | The gift, the recipient, the place the request comes from, the claim's record in the store | The relayer sends `claim`, under a lock and a nonce kept in the store, within a daily spending cap |
| `POST /api/wrap/{id}` | Nothing | Nothing. Retired: it answers 410 `wrap_retired` |
| `GET /api/proof`, `GET /api/proof/details` | `GiftClaimed` events from the node named by `BNB_LOGS_RPC` (by default `https://bsc-rpc.publicnode.com`), 15 blocks behind the newest, joined with the first claims recorded in `chains/bnb/deployments/claims-history.json`, and for each listed token `balanceOf(vault)` against `liabilities(token)` at one block | Moves the scan position in the store |

## 6. Where to read next

- [The docs inside the site](apps/web/content/docs): fifteen pages, from sending a first gift to the contract functions.
- [chains/vault-core/ARCHITECTURE.md](chains/vault-core/ARCHITECTURE.md): the new vaults, function by function.
- [chains/base/ARCHITECTURE.md](chains/base/ARCHITECTURE.md) and [chains/bnb/ARCHITECTURE.md](chains/bnb/ARCHITECTURE.md): the first vaults, chain by chain, with a table of which file keeps which security rule on Base.
- The threat models: [the new vaults](chains/vault-core/docs/security/threat-model.md), [the first Base vault](chains/base/docs/security/threat-model.md) and [the first BNB Chain vault](chains/bnb/docs/security/threat-model.md).
