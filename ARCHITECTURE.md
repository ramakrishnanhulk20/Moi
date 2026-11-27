# Moi architecture

This page is the map of Moi: what each part does, how one gift moves, and the exact reads and writes the site makes on each chain. Each chain also has its own deeper write-up: [chains/base/ARCHITECTURE.md](chains/base/ARCHITECTURE.md) and [chains/bnb/ARCHITECTURE.md](chains/bnb/ARCHITECTURE.md). The [README](README.md) has the addresses, the live proof transactions and the commands.

## 1. What each part does

| Part | Where | What it does |
|---|---|---|
| The site | `apps/web` | One Next.js app for both chains. Pages: the landing page, `/send`, `/open`, `/g/{chain}/{id}` for a gift, `/sent` for Your gifts, `/proof`, and `/docs`. It also holds every API route. Base gift pages read the chain straight from the browser, so such a page tells the truth even if Moi's server is down. |
| Base server code | `chains/base/core` | TypeScript. Prices a gift on a pinned Aero pool against a Chainlink price and tries the four calls out before it hands them over. Gates a claim: sign-in check against Privy's public keys, country and declaration, rate limits, value limits, the token's own rules. Signs the approval a Base claim needs. Runs the relayer's sends and the daily refund job. Also holds the browser-only code for notes and links. |
| Base vault | `chains/base/contracts` | `GiftVault.sol`, Solidity 0.8.30. Holds the shares of every gift, one record per gift or drop, and releases them by fixed rules. Immutable. |
| BNB Chain server code | `chains/bnb/core` | TypeScript. Asks the Binance Web3 API for prices and a swap quote, checks and trial-runs the swap, and sends claims through the relayer. Also holds the browser flows the site runs for sending and opening a BNB Chain gift. |
| BNB Chain vault | `chains/bnb/contracts` | `GiftVault.sol`, Solidity 0.8.28. The same job for one friend per gift. Immutable. |
| Sender agent | `chains/bnb/agent` | `moi`, a command line tool that drives the Binance Agentic Wallet to buy a bStock and lock it as a gift. BNB Chain only. |
| The servers | `apps/web/src/app/api` | Base routes live under `/api/base`. BNB Chain's routes have no chain word in the path, because links and tools already out in the world call them, and one catch-all route file serves every path under `/api` that no other file claims. Every route is a few lines that read the request and call one function in the chain's core. |
| The relayers | One wallet per chain | A wallet Moi runs to send claims and pay their fee, so the friend pays nothing. It is held to a gas price ceiling and a daily spending cap. On Base it also sends declines and the daily refunds. On BNB Chain the vault accepts a claim only from this address. |
| The approver | Base only | A separate key whose signature each Base claim needs. It signs an approval that lasts a few minutes and holds no money. The server refuses to start if one key does two jobs. |
| The keeper | `apps/web/src/app/api/base/keeper` | Called once a day at 03:00 UTC by Vercel's schedule. It returns expired gifts to their senders through the relayer. |
| The store | Upstash Redis | One database for both chains, with every key naming its chain. It holds claim reservations, locks, relayer nonces, daily spend, rate limits and the proof count's scan position. |
| Sign-in | Privy | Email or Google. Privy makes the friend's wallet. On Base, Moi's server checks the sign-in itself against Privy's public keys. Moi does not hold the wallet's keys. |
| The proof count | `apps/web/src/server/proofCount.ts` | Reads each vault's `GiftClaimed` events and the vaults' holdings, and leaves out the wallets listed in `chains/team-wallets.json`. |

## 2. Diagrams

One gift, from the sender's click to the friend's wallet. It is the same on both chains, and the [how a gift works](apps/web/content/docs/how-a-gift-works.mdx) page names where they differ.

```mermaid
sequenceDiagram
  autonumber
  participant S as Sender
  participant P as Moi page
  participant W as Sender wallet
  participant C as Chain and vault
  participant M as Moi server
  participant F as Friend
  S->>P: Pick chain, stock, amount, note and wait
  P->>P: Make a one-time gift key in the browser
  Note over P: The private half of the key never leaves this browser
  P->>M: Ask for a price and the purchase
  M-->>P: A purchase that was priced and tried out
  P->>S: Show the checked gift
  S->>P: Press Send this gift
  P->>W: Ask the wallet to sign the steps
  W->>C: Buy the stock, allow the vault, lock the gift
  C-->>P: The gift is in the vault
  P->>S: Show the link with the key after the hash mark
  S->>F: Send the link
  F->>P: Open the link
  P->>C: Read the gift and check that the key fits
  F->>P: Sign in with email or Google
  F->>P: Tick the declaration and press Open my gift
  P->>M: Claim request, signed with the gift key
  M->>C: Moi relayer sends the claim and pays the fee
  C-->>F: The shares arrive in the friend wallet
  P->>C: Look for the opened event
  P->>F: The page says it is yours
```

How the parts fit. The two chains share one store, and every key in it names its chain, so the two never touch each other's keys.

```mermaid
flowchart LR
  subgraph browser["In the browser"]
    sender["Sender: send page and own wallet"]
    friend["Friend: gift page and sign-in"]
  end
  subgraph app["Moi site, one Next.js app"]
    baseRoutes["Base routes under /api/base"]
    bnbRoutes["BNB Chain routes, one catch-all under /api"]
    baseCode["Base server code: chains/base/core"]
    bnbCode["BNB Chain server code: chains/bnb/core"]
    cron["Daily refund job, Base only"]
  end
  store[("Shared store: Upstash, every key names its chain")]
  privy["Privy: sign-in and the friend wallet"]
  subgraph onBase["Base"]
    baseVault["GiftVault on Base"]
    baseTokens["Coinbase stock tokens and the Policy Registry"]
    baseMarket["Aero pools, Chainlink feeds, Coinbase country stamp"]
    baseRelayer["Moi relayer wallet, Base"]
    paymaster["Coinbase paymaster, for passkey wallets only"]
  end
  subgraph onBnb["BNB Chain"]
    bnbVault["GiftVault on BNB Chain"]
    bnbTokens["bStock tokens"]
    binance["Binance Web3 API: prices, swap quote, trial run"]
    bnbRelayer["Moi relayer wallet, BNB Chain"]
  end
  sender -->|"gift terms, key address, key proof"| baseRoutes
  sender -->|"stock, amount, wallet address"| bnbRoutes
  friend -->|"claim request, signed with the gift key"| baseRoutes
  friend -->|"claim request, signed with the gift key"| bnbRoutes
  friend <-->|"email code or Google"| privy
  baseRoutes --> baseCode
  bnbRoutes --> bnbCode
  cron --> baseCode
  baseRoutes -->|"sponsor request"| paymaster
  baseCode <--> store
  bnbCode <--> store
  baseCode -->|"load Privy public keys"| privy
  baseCode -->|"quote, price, simulate"| baseMarket
  bnbCode -->|"signed requests"| binance
  baseCode -->|"approved claim, decline, refund"| baseRelayer
  bnbCode -->|"claim"| bnbRelayer
  baseRelayer --> baseVault
  bnbRelayer --> bnbVault
  sender -->|"buy, allow, create the gift"| baseVault
  sender -->|"buy, allow, create the gift"| bnbVault
  friend -.->|"reads the gift"| baseVault
  friend -.->|"reads the gift"| bnbVault
  baseVault --> baseTokens
  bnbVault --> bnbTokens
```

Inside each server part, the code is split into modules. An arrow means a module in the first group imports and runs code from the second.

```mermaid
flowchart TB
  web["apps/web: pages and API routes"]
  subgraph base["Base server code: chains/base/core"]
    bEntry["Entry points<br/>send, gate, decline, walletChallenge, keeper, boot"]
    bWho["Who may claim<br/>approver, identity, privy, walletProof, country, stamp, declaration, clientAddress, ratelimit, gateTokens"]
    bPrice["Price and value<br/>quote, price, value, valueCache, aero, stocks, stockList, tokenWatch"]
    bSend["Sending<br/>relayer"]
    bData["Chain and records<br/>store, chain, http, env, deployment, b20, vault, eip712, builderCode, failure"]
    bBrowser["Browser only<br/>note, link"]
  end
  subgraph bnb["BNB Chain server code: chains/bnb/core"]
    nServer["Server<br/>http, server-deps, env"]
    nHandlers["Handlers<br/>quote, claim, status, stocks, judge, privy, judge-message"]
    nBuy["Buying<br/>buy, checks, batchSim, web3api, gas, execute"]
    nRelay["Claim sender<br/>relayer"]
    nData["Gift and chain data<br/>create, gift, vault, chain, amounts, eligibility, store"]
    nBrowser["Browser code<br/>client: send, batch, claim, x402, judge"]
  end
  web --> bEntry
  web --> bBrowser
  web --> nServer
  web --> nBrowser
  bEntry --> bWho
  bEntry --> bPrice
  bEntry --> bSend
  bEntry --> bData
  bWho --> bPrice
  bWho --> bData
  bPrice --> bWho
  bPrice --> bData
  bSend --> bData
  nServer --> nHandlers
  nServer --> nBuy
  nServer --> nRelay
  nServer --> nData
  nHandlers --> nBuy
  nHandlers --> nRelay
  nHandlers --> nData
  nBuy --> nData
  nRelay --> nBuy
  nRelay --> nData
  nBrowser --> nBuy
  nBrowser --> nRelay
  nBrowser --> nData
  nBrowser --> nHandlers
```

## 3. The two vaults

Each vault is OpenZeppelin-based, has no upgrade path, and `renounceOwnership()` always reverts. Gift states on Base are 0 None, 1 Open, 2 Claimed, 3 Declined, 4 Closed and 5 Refunded. On BNB Chain they are 0 None, 1 Open, 2 Claimed and 3 Refunded. Both vaults sign under the EIP-712 domain name `Moi`, with version `2` on Base and `1` on BNB Chain, plus the chain id and the vault's address.

### Base

Source: `chains/base/contracts/src/GiftVault.sol`. The vault is `Ownable2Step`, `Pausable`, `ReentrancyGuardTransient` and `EIP712`. It holds up to 32 listed tokens, 1 to 500 slots a gift, a claim window of at least one hour, a lifetime of at most 90 days, a note of at most 512 bytes, and an approval deadline at most 10 minutes ahead. `createGift` and `claim` stop while the vault is paused. `decline`, `close` and `refund` never do.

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

### BNB Chain

Source: `chains/bnb/contracts/src/GiftVault.sol`. It holds up to 32 listed tokens, a lifetime from 1 hour to 90 days and a note of at most 512 bytes. Gift numbers start at 1. `claim` is for the relayer address only, and stops while the vault is paused. `refund` never stops. A claim works strictly before the expiry and a refund from the expiry on.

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

## 4. The reads and writes the site makes

Three rules hold on both chains. Every write to a chain comes from the sender's own wallet or from Moi's relayer. The friend's page writes nothing: it signs a claim with the link's key and asks the relayer to send it. Everything the page shows about a gift is read from the vault, never from a server's word alone. The gift's key never leaves the browser: only signatures made with it go to a server.

### 4.1 Base (chain ids 8453 and 84532)

The browser reads the chain straight from a public node with the vault's ABI (`apps/web/src/lib/giftRead.ts`, `sendChain.ts`, `sentRead.ts`).

Reads on a gift page, `/g/base/{id}` or `/g/base-sepolia/{id}`:

| Read | Why |
|---|---|
| `getBlock('latest')` | The chain's own clock is the block's timestamp. The page decides whether a gift has run out by it, never by the device's clock. |
| `getGift(giftId)` on the vault | Status, sender, key address, times, slots and sealed note. The key address must equal the address of the key in the link before the page signs anything. |
| One multicall at that block: `slotsLeft(giftId)`, `giftSharesPerSlot(giftId)`, `senderAllowed(giftId)` on the vault, and `name()`, `symbol()`, `decimals()` on the gift's token | Slots left, the share count as the token itself counts it, whether the token has since blocked the sender, and the token's text. |
| `waitForTransactionReceipt` after a relayed claim, then a search of its logs for `GiftClaimed` from the vault with this gift and this recipient | The page says "It's yours." only on that event. |

Reads on the send page, `/send`:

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
| `GET /api/base/keeper`, daily | Gifts that have run out, and what each was worth when it was made | The relayer sends `refund` for up to 50 a run |
| `GET /api/proof`, `GET /api/proof/details` | `GiftClaimed` events from the vault's deploy block to 10 blocks behind the newest, and for each listed token `balanceOf(vault)` against `liabilities(token)` at one block | Moves the scan position in the store |

### 4.2 BNB Chain (chain id 56)

The browser reads the chain from `https://bsc-dataseed.bnbchain.org` (`apps/web/src/lib/bnbChain.ts`).

Reads on a gift page, `/g/bnb/{id}`:

| Read | Why |
|---|---|
| `GET /api/gift/{id}` | The server reads the vault's `getGift`, the token's name, symbol and decimals and `senderIsCompliant(giftId)`. The page shows the gift only if the key in the link produces the key address the vault stores for it. |
| `waitForTransactionReceipt` after a claim, up to 2 minutes, then a search of its logs for `GiftClaimed` from the vault with this gift and this recipient | The page says "It's yours." only on that event. |

Reads on the send page, `/send`:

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

## 5. Where to read next

- [The docs inside the site](apps/web/content/docs): fifteen pages, from sending a first gift to the contract functions.
- [chains/base/ARCHITECTURE.md](chains/base/ARCHITECTURE.md) and [chains/bnb/ARCHITECTURE.md](chains/bnb/ARCHITECTURE.md): per-chain detail, with a table of which file keeps which security rule on Base.
- The threat models: [Base](chains/base/docs/security/threat-model.md) and [BNB Chain](chains/bnb/docs/security/threat-model.md).
