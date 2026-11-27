# Moi

Moi is the gift of money Tamil families give at weddings, written in the family notebook so it is never forgotten.

Send someone their first stock as a link. They open it with an email address or a Google account: no wallet app, no seed phrase, and no network fee, because Moi pays it.

[Live app](https://moigift.site) · [Docs](https://moigift.site/docs) · [X](https://x.com/moi_gift)

In thirty seconds:

- A sender picks a company and an amount from $1 to $100, and pays from their own wallet.
- That wallet buys tokens that stand for shares of the company and locks them in a vault, a public program on a blockchain. The sender gets a link.
- The friend opens the link, signs in with an email or Google, and the shares go to a wallet made for them on the spot.
- Moi runs on two chains, Base and BNB Chain. Each has its own vault, live on its main network with real tokenized stocks.

## Live deployments

A gift's chain is the one the sender picks, and every gift link names it. Neither chain is the default.

| Chain | Network | GiftVault | Source | Deployed |
|---|---|---|---|---|
| Base | Main network, chain id 8453 | [`0xf97e6c5e16233092a566a619c5e74F2303139C74`](https://basescan.org/address/0xf97e6c5e16233092a566a619c5e74F2303139C74) | [Sourcify, exact match](https://repo.sourcify.dev/8453/0xf97e6c5e16233092a566a619c5e74F2303139C74) | 25 November 2026, block 61,980,240 |
| Base | Sepolia test network, chain id 84532 (practice gifts) | [`0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa`](https://sepolia.basescan.org/address/0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa) | [Sourcify, exact match](https://repo.sourcify.dev/84532/0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa) | 16 November 2026, block 59,415,901 |
| BNB Chain | Main network, chain id 56 | [`0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C`](https://bscscan.com/address/0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C) | [Sourcify, exact match](https://repo.sourcify.dev/56/0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C) | 7 October 2026, block 126,281,406 |

The wallets Moi runs, which are also on the published list in [chains/team-wallets.json](chains/team-wallets.json):

| Role | Base | BNB Chain |
|---|---|---|
| Owner: can pause the vault and edit the stock list. Cannot move a gift. | [`0x96E854aBDdc5C618ca843956d1303017b586aB75`](https://basescan.org/address/0x96E854aBDdc5C618ca843956d1303017b586aB75) | [`0x96E854aBDdc5C618ca843956d1303017b586aB75`](https://bscscan.com/address/0x96E854aBDdc5C618ca843956d1303017b586aB75) |
| Relayer: sends every claim and pays its fee, so the friend pays nothing | [`0x848f950e3a61c9504b1dFC623fd2cC8731Dfb283`](https://basescan.org/address/0x848f950e3a61c9504b1dFC623fd2cC8731Dfb283) | [`0x93596EBf4e4B3ACEAb8Af2B4FeA6157e3F7fb7A9`](https://bscscan.com/address/0x93596EBf4e4B3ACEAb8Af2B4FeA6157e3F7fb7A9) |
| Approver: signs the approval a Base claim needs. Set at deploy, and the owner can schedule a change that takes effect after 48 hours | [`0x7C08587822e001862E7Ac40101A5a2C46074b9da`](https://basescan.org/address/0x7C08587822e001862E7Ac40101A5a2C46074b9da) | Not used |
| Deployer | [`0x6bBB058Aacd776F7F073b1abEcE89720B8465A5E`](https://basescan.org/address/0x6bBB058Aacd776F7F073b1abEcE89720B8465A5E), no power over the vault now | [`0x69F1Cc47f7969dC8E2B0b1369059591A674FB15f`](https://bscscan.com/address/0x69F1Cc47f7969dC8E2B0b1369059591A674FB15f) |

The giftable stocks are read from each vault with `listedTokens()`. On Base there are ten, Coinbase tokenized stocks (B20 tokens): AAPL, AMZN, GOOGL, META, MSFT, MSTR, NVDA, SNDK, SPCX and TSLA. On BNB Chain there are nine bStocks: AAPLB, NVDAB, TSLAB, MSFTB, AMZNB, GOOGLB, METAB, SPYB and QQQB. Every token address is on the [contracts page](https://moigift.site/docs/contracts).

### Live proof

Each chain has a gift that was made and opened on its main network. All four transactions succeeded, and every wallet in them is on the team list, so the proof page does not count them as people.

| Chain | What happened | Transaction | Mined (UTC) |
|---|---|---|---|
| Base | Gift 1 made in one transaction carrying four calls: approve USDC, swap 1 USDC for NVDAc on Aero, approve the vault, `createGift` | [`0xbfe7bdc9...c80518`](https://basescan.org/tx/0xbfe7bdc917783e710b583c96438cba8e14c38c7685e13095dd844cd432c80518) | 25 November 2026, 06:23:06 |
| Base | Gift 1 opened with an email sign-in, 28 minutes 20 seconds later, with Moi's relayer paying the fee | [`0x540c4f8c...e2de8`](https://basescan.org/tx/0x540c4f8ccaf9c1fa33c9f768e4ace09ccd411c8ecf0a490921b26374992e2de8) | 25 November 2026, 06:51:26 |
| BNB Chain | Gift 15 made in one wallet confirmation | [`0x87392d17...c98a447`](https://bscscan.com/tx/0x87392d1748ab6843a1608a1fd9630a0928633117f2601a2b160b37bfcc98a447) | 27 November 2026, 04:11:17 |
| BNB Chain | Gift 15 opened 51 seconds later, with Moi paying the fee | [`0x7427e98e...f65c96`](https://bscscan.com/tx/0x7427e98e372f70a34c72b33ca50bdd6d7626cb0ffca91fb23c3f9d7850f65c96) | 27 November 2026, 04:12:08 |

Read the vaults yourself. You need [Foundry](https://getfoundry.sh)'s `cast` and no keys. These calls only read, and the answers below were read on 27 November 2026.

```sh
cast call 0xf97e6c5e16233092a566a619c5e74F2303139C74 "nextGiftId()(uint256)" --rpc-url https://mainnet.base.org
cast call 0xf97e6c5e16233092a566a619c5e74F2303139C74 "owner()(address)" --rpc-url https://mainnet.base.org
cast call 0xf97e6c5e16233092a566a619c5e74F2303139C74 "paused()(bool)" --rpc-url https://mainnet.base.org
cast call 0xf97e6c5e16233092a566a619c5e74F2303139C74 "serviceEnd()(uint64)" --rpc-url https://mainnet.base.org
cast call 0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C "nextGiftId()(uint256)" --rpc-url https://bsc-dataseed.bnbchain.org
cast call 0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C "relayer()(address)" --rpc-url https://bsc-dataseed.bnbchain.org
```

```text
2
0x96E854aBDdc5C618ca843956d1303017b586aB75
false
1814399999 [1.814e9]
16
0x93596EBf4e4B3ACEAb8Af2B4FeA6157e3F7fb7A9
```

`nextGiftId()` is the number the next gift will get. Gift numbers start at 1, so Base had made 1 gift and BNB Chain 15 when these were read. Both numbers rise as people send. `serviceEnd()` is 30 June 2027, 23:59:59 UTC: the Base vault takes no gift that would expire after it. The [proof docs](https://moigift.site/docs/proof) have more reads, including one that shows a gift's state.

## Overview

Moi lets you give someone their first stock. You pick a company and an amount in dollars. Your own wallet buys tokens that stand for shares of that company and locks them in a vault. You get a link to send however you like. Your friend opens it with an email address or a Google account, and the shares go into a wallet made for them on the spot. Your friend never has to know what a wallet is.

The tokens come from other companies, not from Moi. Each issuer says it holds the real shares behind its tokens, and what rights a token carries is set by its issuer. Moi is not investment advice, and gifts are not available to people in the places each chain's rules exclude, which the [Base](https://moigift.site/docs/base) and [BNB Chain](https://moigift.site/docs/bnb-chain) pages list.

| | Giving a stock today | Giving a stock with Moi |
|---|---|---|
| What the giver needs | A brokerage account | A wallet holding USDC (Base) or USDT (BNB Chain), and a little ETH or BNB for the network fee. On Base, a passkey wallet made on the send page can have its fee paid by Moi |
| What the friend needs | A brokerage account of their own | An email address or a Google account |
| How the stock moves | A transfer between the two accounts | A link. The vault pays the shares to the wallet made behind the friend's sign-in |
| Fee for the friend | Depends on the brokers | None. Moi's relayer pays the network fee, within a daily limit Moi sets |
| Checks on the friend | Each broker's identity checks | Moi checks the place the request comes from and asks the friend to declare they are not in a blocked place. This is not an identity check |
| If the friend never opens it | Depends on the brokers | The shares go back to the sender. On Base the sender can also take a gift back at any time while it waits |
| Record | Broker statements | Public. Every opening is an event in the vault, counted on the proof page |

What Moi never does:

- Moi never holds the money in a gift. The shares sit in the vault, where anyone can look.
- The vault has no function that sends a gift's shares anywhere except to the person who opens it or back to the sender. Not even the owner can move them, and the contract cannot be upgraded.
- Moi cannot open your link for you. The key is in the part of the link after the `#` sign, which a browser never sends to a server.

## Features

### For the person sending

- One form: pick the chain, the stock, an amount from $1 to $100, an optional note, and how long the gift waits (1, 7, 30 or 90 days).
- On Base a gift can go to a group. A drop is one link for 2 to 500 people, each getting an equal share once, up to $1,000 in all and at least $1 a person.
- One wallet confirmation where the wallet can batch calls as one all-or-nothing step. On Base that is any wallet that reports it can. On BNB Chain it is a wallet that reports it can, such as MetaMask and OKX Wallet. Other wallets ask once per step.
- A person with no wallet can press **I'm new: make me a wallet** on Base. It opens Base's passkey wallet, secured by a face or fingerprint, and Moi pays that wallet's network fee when its daily sponsorship limit allows.
- Checks before the wallet signs. On Base the browser decodes all four calls the server hands over and holds them against what the sender chose. On BNB Chain the swap goes to one pinned router, approvals are for the exact amount, and a batch must pass a trial run on a node first.
- The gift's key is made in the sender's browser and saved there before the wallet is asked for anything, so a closed tab never loses a gift. The send page shows an unfinished gift with **Finish the gift** or **Forget this gift**.
- A note travels with the gift. A note to one friend is sealed on the sender's device with a key derived from the link, so only someone holding the link can read it. A note on a drop is public, and the send page says so.

### For the friend

- Open the link, sign in with an email code or Google, tick the declaration, press **Open my gift**. Privy makes the wallet behind the sign-in. There is no app, no seed phrase and no fee.
- The page says "It's yours." only after it has read the vault's own record of the payment, never on a server's word alone.
- The key stays in the tab. The page takes it out of the address bar at once, and the sign-in code loads only after that.
- On Base, a gift to one friend has a hand-back button, which returns it to the sender with no sign-in.

### For getting a gift back

- On Base, a gift to one friend can be taken back at any time while it waits, from Your gifts, as long as that browser still holds the link. A drop's sender can close it at any time. After a gift runs out, any wallet can return it, and a daily job at 03:00 UTC does it for gifts worth at least 50 cents to each person, up to 50 a run.
- On BNB Chain a gift that has run out is taken back with one button on Your gifts, and any wallet can send the call.
- Every return pays the sender stored in the gift, never another address. Returns work while the vault is paused.

### For anyone checking

- The [proof page](https://moigift.site/proof) counts the people who own a stock because of Moi, read from each vault's own events with the team's wallets left out. It also shows each vault's holdings next to what its open gifts owe, and links every opening's transaction.
- The [docs](https://moigift.site/docs) live inside the site: fifteen pages, from a first send to the contract functions.
- BNB Chain has a sender agent, `moi`, a command line tool that drives the Binance Agentic Wallet to buy a stock and lock it as a gift under limits set in the Binance app. [The agent page](https://moigift.site/docs/sender-agent) has the commands.
- The source of all three vaults is verified on Sourcify as an exact match.

## How it fits together

One gift from the sender's click to the friend's wallet. It is the same on both chains, and the table on the [how a gift works](https://moigift.site/docs/how-a-gift-works) page names where they differ.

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

The parts. Moi is one Next.js site with a server part for each chain. The two chains share one store, and every key in it names its chain.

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

[ARCHITECTURE.md](ARCHITECTURE.md) explains each part and lists the exact reads and writes the site makes on each chain.

## The two-minute judge path

You need a wallet that holds $1 of USDC on Base or USDT on BNB Chain, plus a little ETH or BNB for the fee. If you have none, skip to the drop link below.

1. Open [moigift.site](https://moigift.site) and press **Send a stock**.
2. Under "The stock" the page says "Pick the chain you will pay from." Press **Base** or **BNB Chain**. Neither is preselected. Pick any stock.
3. Type `1` in the amount box. The least a gift can cost is $1. Leave it set to one friend. Tick the declaration, then press **Use my wallet** on Base or **Connect a wallet** on BNB Chain and connect.
4. When the page says "This gift checks out.", press **Send this $1 gift** and confirm in your wallet. When the page says "Your gift is ready.", press **Show**, then **Copy the link**.
5. Open a private window and paste the link. Press **Sign in to open it**, sign in with an email code, tick the declaration and press **Open my gift**. The page says up to two minutes and then "It's yours."
6. Open [moigift.site/proof](https://moigift.site/proof). Within about a minute your opening is in the count and in the list of openings, with a link to its transaction.
7. Open [moigift.site/docs](https://moigift.site/docs) and read the sidebar: Overview, Getting started, New to crypto, Send a gift, Open a gift, Your gifts, How a gift works, Base, BNB Chain, Proof, Security, Contracts and addresses, API, Sender agent, FAQ.

No wallet or no dollars: skip steps 1 to 4. Open the judge drop link and carry on from step 5.

```text
JUDGE DROP LINK (placeholder): the real link goes only in the submission form, never in this repository.
```

## Quick start for developers

You need Node 22 or newer and npm, and [Foundry](https://getfoundry.sh) for the contracts. The counts below were run on Node 26.7.0, npm 11.19.0 and forge 1.8.6.

```sh
git clone https://github.com/ramakrishnanhulk20/Moi.git
cd Moi
npm ci
cd chains/base/contracts
sh install-deps.sh
forge build
cd ../../..
npm test
```

`npm test` runs every TypeScript suite: the site, both chains' server code and the BNB Chain sender agent. It needs no `.env` and no network. The `forge build` comes first because one Base test compares the server's copy of the vault's ABI with the compiled contract, and fails, rather than skips, when the compiled file is missing. `install-deps.sh` installs the pinned Solidity libraries (OpenZeppelin Contracts v5.7.0 and forge-std v1.17.0, and for Base also `base-std`) into an ignored `lib` folder. These steps were run in a fresh clone with no `.env` on 27 November 2026, and every suite passed.

The contract tests:

```sh
cd chains/base/contracts
FOUNDRY_PROFILE=unit forge test --match-path "test/unit/*"

cd ../../bnb/contracts
sh install-deps.sh
forge test
```

The BNB Chain run includes 10 fork tests and 19 attack tests that read BNB Chain mainnet, so it needs a network connection. The Base run above is the unit profile and works offline. On Windows, a very deep folder path can make `install-deps.sh` stop with "cannot write keep file". Clone near the root of a drive, or run `git config --global core.longpaths true` first.

To run the site, copy `.env.example` to `.env` at the repository root, fill in the settings below, and run:

```sh
npm run dev
```

The site is then at http://localhost:3000. Never commit `.env`. The tests do not read it. With no `.env` at all the site still starts: in a fresh clone on 27 November 2026 `/`, `/send`, `/proof`, `/docs` and `/docs/contracts` answered 200, while `/api/base/stocks` answered 500 and `/api/stocks` answered 503 until their settings were added.

| Name | What it is for | Where you get it |
|---|---|---|
| `NEXT_PUBLIC_PRIVY_APP_ID` | The Privy app that signs the friend in. Public, 25 letters and digits. | Create an app at [dashboard.privy.io](https://dashboard.privy.io). Switch on Email, Google, and "Return user data in an identity token". Allow `http://localhost:3000` while you develop. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | The store both chains share: claim records, locks, nonces, rate limits. Server only. | A free Redis database at [upstash.com](https://upstash.com). Use its REST URL and token. |
| `BASE_MAINNET_RPC`, `BASE_MAINNET_RPC_FALLBACK` | Base mainnet nodes. `BASE_MAINNET_RPC` alone serves the stock list. | Any Base node provider. No single free endpoint serves everything: Coinbase's node refuses simulations and `https://mainnet.base.org` refuses event lookups, so put one in each setting. |
| `BASE_SEPOLIA_RPC` | A Base Sepolia node for practice gifts and the live proofs. | Any Base Sepolia node provider. |
| `BASE_MAINNET_APPROVER_KEY`, `BASE_MAINNET_RELAYER_KEY` | The server's two Base mainnet keys. The approver signs claims and holds no money. The relayer sends claims and pays their fee. | New wallets you make for this, each with one job. The server refuses to start if a key does two jobs. Keep a small amount of ETH on Base in the relayer only. |
| `BASE_MAINNET_DEPLOYER_KEY`, `BASE_MAINNET_DEPLOYER_ADDRESS`, `BASE_MAINNET_OWNER_ADDRESS`, `BASE_MAINNET_APPROVER_ADDRESS`, `BASE_MAINNET_RELAYER_ADDRESS` | Used only to deploy your own Base vault. The owner is an address, never a key. | New wallets you control, each a different one. |
| `SEPOLIA_DEPLOYER_KEY`, `SEPOLIA_APPROVER_KEY`, `SEPOLIA_RELAYER_KEY`, `SECURITY_TESTNET_KEY` and their `_ADDRESS` settings | Base Sepolia keys for the live proofs and the attack run. Throwaway wallets. | New wallets funded with free Base Sepolia test ETH from a public faucet. |
| `IDENTITY_HASH_KEY` | The key that turns a sign-in account into the hash the store keeps. 0x and 64 hex characters. Server only. | Any secure random generator. |
| `RELAYER_MAX_FEE_PER_GAS_WEI`, `RELAYER_DAILY_CAP_WEI`, `BASE_MAINNET_RELAYER_MAX_FEE_PER_GAS_WEI`, `BASE_MAINNET_RELAYER_DAILY_CAP_WEI` | Optional limits on what each Base relayer pays. Whole wei. Defaults are 0.5 gwei, and a daily cap of 0.01 ETH on Sepolia and 0.005 ETH on mainnet. | You choose them. |
| `CRON_SECRET` | The secret Vercel sends when it runs the daily Base refund job. At least 16 characters. | Set it in the Vercel project, not in `.env`. |
| `CDP_PAYMASTER_URL`, `PAYMASTER_DAILY_GIFTS_PER_SENDER`, `PAYMASTER_DAILY_GIFTS_TOTAL` | Optional. Lets a Base passkey wallet send a gift with no ETH. The URL holds Moi's key, so it is server only. Blank means no sponsorship. The limits default to 5 and 200. | The CDP Portal, under Onchain Tools, Paymaster, for the Base mainnet URL. |
| `OC_API_KEY`, `OC_SECRET_KEY` | Moi signs every Binance Web3 API request with these. | The Binance Web3 API developer portal at web3.binance.com/en/dev-portal. |
| `DEPLOYER_PRIVATE_KEY`, `RELAYER_PRIVATE_KEY` | BNB Chain keys. The deployer deploys the vault and is the test sender in scripts. The relayer sends claims and pays their fee. | Two new wallets. Fund the deployer with a little BNB and USDT, the relayer with a little BNB. |
| `MOI_RELAYER_ADDRESS`, `MOI_OWNER_ADDRESS`, `MOI_VAULT_ADDRESS` | The relayer's public address, the address that will own the vault, and the deployed vault. The live vault is `0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C`. | Your own addresses. The vault address is printed by `chains/bnb/contracts/deploy.sh`. |
| `BSC_RPC_URL`, `BNB_LOGS_RPC` | Optional. A BNB Smart Chain node, and the node the proof count reads claim events from. Both https. | Any BNB Chain node provider. Blank uses `https://bsc-dataseed.bnbchain.org` and `https://bsc-rpc.publicnode.com`. |
| `MOI_RELAYER_MAX_GAS_PRICE_WEI`, `MOI_RELAYER_DAILY_CAP_WEI` | Optional limits on the BNB relayer. Defaults are 3 gwei and 0.002 BNB a day. | You choose them. |
| `MOI_PUBLIC_ORIGIN`, `MOI_SERVER_ORIGIN` | The site address printed in gift links, and where the sender agent reads a stock's price. https in production. | Your site address. |
| `ETHERSCAN_API_KEY` | Read only by `chains/bnb/contracts/verify.sh`. | [etherscan.io/myapikey](https://etherscan.io/myapikey). The BscScan step needs a paid plan, and Sourcify needs no key. |
| `MOI_JUDGE_SEED`, `MOI_JUDGE_POOL`, `MOI_JUDGE_COUNT`, `MOI_JUDGE_STOCK`, `MOI_JUDGE_USD_EACH`, `MOI_JUDGE_START`, `MOI_JUDGE_CODE` | The judge-gift scripts for BNB Chain, which pre-fund gifts for judges. | A secure random 32-byte seed, and values you choose. `.env.example` explains each. |
| `MOI_ALLOW_MEMORY_STORE`, `MOI_DEV_COUNTRY`, `MOI_DEV_ALLOW_UNKNOWN_COUNTRY`, `PORT` | Local development only: run without Upstash in one process, the country a local request claims, and the port for `npm run serve --workspace=@moi/bnb`. | You choose them. |
| `MOI_WRAP_PRICE_USD`, `MOI_PAYOUT_ADDRESS` | Read only by `npm run check:b402 --workspace=@moi/bnb`, a check of the retired wrap payment. The server reads neither. | You choose them. |

`.env.example` holds the same names with the comments that explain each.

The sender agent installs separately. Put `MOI_VAULT_ADDRESS`, `MOI_SERVER_ORIGIN`, `MOI_PUBLIC_ORIGIN` and, if you like, `BSC_RPC_URL` in `.env`, install the Binance Agentic Wallet command line with `npm install -g @binance/agentic-wallet@1.10.0`, and run `npm run moi -- status`.

## API

Moi's pages talk to these routes, and you can too. Paths are relative to the site's address. [The API page](https://moigift.site/docs/api) has every request body, answer and error code.

| Chain | Route | What it does |
|---|---|---|
| Base | `POST /api/base/send` | Prices a gift and returns the four calls to sign. 12 requests a minute per address. |
| Base | `POST /api/base/claim` | Checks a claim, signs an approval, then relays the claim or hands the approval back. |
| Base | `POST /api/base/decline` | Hands a gift to one friend back to its sender, relayed by Moi. |
| Base | `POST /api/base/wallet-challenge` | Starts the outside-wallet path with a one-time message to sign. |
| Base | `GET /api/base/stocks` | The ten stocks a gift can hold, with prices. Cached 30 seconds. |
| Base | `GET /api/base/keeper` | The daily refund run. Only the platform's schedule may call it. |
| Base | `POST` and `GET /api/base/paymaster` | Fee sponsorship for a Base passkey wallet's gift. |
| BNB Chain | `GET /api/stocks` | The vault's listed stocks with prices and market status. Cached 30 seconds. |
| BNB Chain | `POST /api/quote` | A checked swap for a wallet, or the approval it needs first. |
| BNB Chain | `GET /api/gift/{id}` | A gift's public facts, read from the chain. |
| BNB Chain | `POST /api/claim` | Submits a claim and has Moi's relayer pay for it. |
| BNB Chain | `POST /api/wrap/{id}` | Retired. Answers 410 `wrap_retired` and takes no payment. |
| Both | `GET /api/proof` and `GET /api/proof/details` | The proof count for every chain Moi is live on. Cached 30 and 60 seconds. |

Base's POST routes take JSON of at most 16,384 bytes. A refusal is `{ "kind": "refused", "code": "rate_limited" }` with a fixed code. BNB Chain's routes answer `{ "ok": true, ... }` or `{ "ok": false, "error": "<code>" }`, take bodies of at most 8 KB, and allow each client 30 POST and 120 GET requests a minute. No answer ever carries text from a server, a wallet or a chain.

Try the public reads (no output is pasted here, because the answers move):

```sh
curl https://moigift.site/api/base/stocks
curl https://moigift.site/api/stocks
curl https://moigift.site/api/proof
```

## Test results

These ran on 27 November 2026 with Node v26.7.0, npm 11.19.0 and forge 1.8.6. Each block below is the command, then the summary lines of its run exactly as printed.

```text
cd apps/web && npx vitest run
 Test Files  31 passed (31)
      Tests  862 passed (862)

cd chains/base/core && npm test
 Test Files  37 passed (37)
      Tests  1149 passed (1149)

cd chains/bnb/core && npm test
 Test Files  32 passed | 2 skipped (34)
      Tests  533 passed | 2 skipped (535)

cd chains/bnb/agent && npm test
 Test Files  4 passed (4)
      Tests  50 passed (50)

cd chains/base/contracts && FOUNDRY_PROFILE=unit forge test --match-path "test/unit/*"
Ran 2 test suites in 1.07s (1.09s CPU time): 92 tests passed, 0 failed, 0 skipped (92 total tests)

cd chains/bnb/contracts && forge test
Ran 8 test suites in 24.30s (50.05s CPU time): 127 tests passed, 0 failed, 0 skipped (127 total tests)
```

That is 2,594 TypeScript tests and 219 contract tests passing. The 2 skipped BNB core tests are fork tests: they run with `MOI_FORK_TESTS=1` and need `anvil` and a network connection.

The 127 BNB Chain contract tests are 79 unit tests, 8 fuzz tests at 10,000 runs each, 8 reentrancy tests, 10 fork tests against the real NVDAB token, 19 attack tests on a fork of the live vault, 2 test-vector checks and 1 invariant test.

What these runs do not cover. The TypeScript suites run offline, so none touches a live network, a wallet or Privy's sign-in round trip. The Base contract run is the unit profile only: the Base fork tests and the invariant test in `chains/base/contracts/test/fork` and `test/invariant` were not part of it. The live proofs, the transactions above and the attack records below cover the chain side.

## Gas and cost in plain English

Moi charges no fee on either chain. What a gift costs in network fees, from the receipts of the live proof transactions:

| Action | Chain | Gas used | Fee paid | Who pays |
|---|---|---|---|---|
| One-confirmation gift, four calls in one transaction | Base | 697,286 | 0.00000444 ETH | The sender. On Base a passkey wallet's fee can be paid by Moi |
| Opening a gift | Base | 125,589 | 0.00000075 ETH, Base's data fee to Ethereum included | Moi's relayer |
| One-confirmation gift | BNB Chain | 577,414 | 0.0000295 BNB | The sender |
| Opening a gift | BNB Chain | 119,609 | 0.00000598 BNB | Moi's relayer |

The BNB Chain fees were paid at 0.051 gwei for the gift and 0.05 gwei for the claim. The Base gift paid 0.00637 gwei on Base and the claim 0.006 gwei.

Two more figures on BNB Chain. Before a wallet opens, the send page runs the whole batch once as a trial on a node. That trial adds up each call's gas on its own and comes to about 1.04 million gas (1,042,946 in a run on 26 November 2026), much more than the 577,414 the chain charged for gift 15. Claims on BNB Chain use about 120,000 to 145,000 gas: 119,609 for gift 15, 127,109 for each of the first two mainnet claims, 136,697 and 136,709 for the next two, and about 144,500 inside the call on a fork of the live vault ([chains/bnb/docs/security/attacks/contract.txt](chains/bnb/docs/security/attacks/contract.txt)).

Moi's relayer limits what it spends. On BNB Chain the default is a 3 gwei ceiling and 0.002 BNB a day, and one sending wallet's gifts can use at most a tenth of that day's budget. On Base the default is a 0.5 gwei ceiling and 0.005 ETH a day on mainnet.

## Project structure

```text
apps/web                     the site for both chains: pages, /docs, and the API routes
apps/web/content/docs        the fifteen docs pages
chains/base/contracts        GiftVault.sol for Base, its Foundry tests, deploy scripts and deployment records
chains/base/core             Base server code in TypeScript: pricing, claim gate, relayer, keeper, notes, links
chains/base/security         the attack run against the live Base Sepolia vault, with every transaction
chains/base/docs/security    the Base threat model
chains/bnb/contracts         GiftVault.sol for BNB Chain, its Foundry tests (unit, fuzz, invariant, fork, attacks), deploy and verify scripts
chains/bnb/core              BNB Chain server code in TypeScript: Binance API client, quote checks, claim relayer, browser send flows
chains/bnb/agent             moi, the sender agent for the Binance Agentic Wallet
chains/bnb/docs/security     system description, threat model and attack record for BNB Chain
chains/bnb/deployments       the early BNB Chain claims, rebuilt once from the chain's history
chains/team-wallets.json     the published list of Moi's own wallets, left out of every count
packages/web                 Moi's first site, for BNB Chain only
ARCHITECTURE.md              what each part does and the exact reads and writes the site makes
```

Adding a chain means a new folder under `chains` and one line in each of the site's chain lists, such as the vault list (`apps/web/src/lib/vaults.ts`) and the stock sources (`apps/web/src/lib/stockFeed.ts`).

## Tech stack

| Layer | What Moi uses |
|---|---|
| Chains | Base mainnet (8453) and Base Sepolia (84532) for practice, BNB Smart Chain mainnet (56) |
| Contracts | Solidity 0.8.30 on Base and 0.8.28 on BNB Chain, OpenZeppelin Contracts v5.7.0, Foundry with forge-std v1.17.0, and `base-std`, Base's Solidity library for its B20 token and Policy Registry precompiles |
| Server code | TypeScript 7.0.2, viem 2.57.20 (2.57.3 in the BNB Chain packages), zod 4.6.7 (4.6.5 for BNB Chain), jose 6.2.12, ox 1.8.18, Vitest 5.1.0 (5.0.3 for BNB Chain) |
| Site | Next.js 16.4.6, React 19.3.1, Tailwind CSS 4.3.5, Fumadocs 16.16.2 for `/docs`, Mermaid 12.1.0 for the diagrams, three.js 0.186.1 with React Three Fiber 9.8.1 and GSAP 3.15.0 for the hero |
| Sign-in | Privy (`@privy-io/react-auth` 3.52.0): email or Google, with an embedded wallet |
| Base services | Aero (formerly Aerodrome) for the swap, Chainlink price feeds, Coinbase's country stamp on the Ethereum Attestation Service, Coinbase's paymaster for passkey wallets, and Base Builder Codes |
| BNB Chain services | The Binance Web3 API (RWA Data, Trading, Transaction simulate) and the Binance Agentic Wallet (`@binance/agentic-wallet` 1.10.0) |
| Shared store | Upstash Redis over REST (`@upstash/redis` 1.41.0, `@upstash/ratelimit` 2.2.1) |
| Hosting | Vercel, with a daily job at 03:00 UTC for Base refunds (`apps/web/vercel.json`) |
| Verification | Sourcify, exact match on all three vaults |

## Security

The rules each chain's code keeps are numbered and cited in its threat model: [Base](chains/base/docs/security/threat-model.md) has rules C1 to C48 and accepted weaknesses N1 to N12, and [BNB Chain](chains/bnb/docs/security/threat-model.md) has rules C1 to C61 and N1 to N9. [The system description for BNB Chain](chains/bnb/docs/security/system-description.md) says what the system does before any protection is added.

- A gift pays out once, in full, to one address: the recipient named in a valid claim, or the stored sender on a return.
- A claim needs a signature by that gift's own key over this vault, this chain, this gift and this recipient. On Base it also needs an approval signed by Moi's server that lasts no more than ten minutes. On BNB Chain only the relayer address the owner set may send it.
- Nobody, the owner included, can move a gift. The vaults have no upgrade path, and `renounceOwnership()` always reverts.
- Taking a gift back never needs Moi. It works from the chain alone, even while the vault is paused.
- The vault asks the stock's own compliance rules whether the original sender is still allowed, and refuses to pay out if the token says no.
- The key never reaches Moi's server. Only signatures made with it do.

The recorded attacks, all refused:

| Chain | Record | Result |
|---|---|---|
| Base | [319 transactions](chains/base/security/results/sepolia-attacks.md) from Moi's own test wallets against the live Base Sepolia vault, built 19 November 2026 | 153 mined and refused for the expected reason, 10 refused in simulation, 47 allowed by design and checked, none broke a rule |
| BNB Chain | [19 attacks](chains/bnb/docs/security/attacks/contract.txt) on a fork of the live vault, recorded 8 October 2026 and passing again in the test run above | 19 passed, 19 refused |
| BNB Chain | [32 attacks](chains/bnb/docs/security/attacks/server-2026-11-26.txt) on the server in process, run 26 November 2026 | 32 attacks, 32 refused |

The [record of each BNB Chain attack, rule by rule,](chains/bnb/docs/security/attacks/README.md) says which rules a script cannot attack. The earlier server run with the wrap attacks is [server.txt](chains/bnb/docs/security/attacks/server.txt).

What is not covered. No attack scripts have been run against the Base main network. These are dated runs, not a claim that the code is audited. Moi does not defend against these: a stock issuer pausing a token or blocking an address (the vault included), a VPN with a false declaration, one person with many email accounts on a drop, a link that reaches the wrong hands, a break-in at Moi's hosting, store or node provider, look-alike sites, the public record of who gave what to whom, and a fall in the stock's price. The [security page](https://moigift.site/docs/security) lists them all.

## Licence

MIT. See [LICENSE](LICENSE).

## Acknowledgments

Moi is built on Base, with Coinbase's tokenized stocks and the B20 token standard, Base's Policy Registry, Builder Codes and Base Account passkey wallet, and Coinbase's paymaster. It is also built on BNB Chain, with the bStocks issued by Binance's partner, the Binance Web3 API and the Binance Agentic Wallet. Thanks to Privy for the friend's wallet, Aerodrome (now Aero) for the swap, Chainlink for prices, Upstash and Vercel for the store and hosting, OpenZeppelin, Foundry, viem and Sourcify for the contracts and their proof, Next.js and Fumadocs for the site and its docs, and three.js, GSAP and Mermaid for what people see. b402 powered the five-cent wrap fee that Moi's first BNB Chain site once took, and no gift needs it now.
