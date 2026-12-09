# Moi

Moi is the gift of money Tamil families give at weddings, written in the family notebook so it is never forgotten.

Send someone their first stock as a link. They open it with an email address or a Google account: no wallet app, no seed phrase, and no network fee, because Moi pays it.

[Live app](https://moigift.site) · [Demo video](https://youtu.be/rR9GEqPLtw8) · [Docs](https://moigift.site/docs) · [X](https://x.com/moi_gift)

In thirty seconds:

- A sender picks a company and an amount: $1 to $100 for one friend, or up to $1,000 for a drop of 2 to 500 people. They pay from their own wallet.
- The vault, a public program on a blockchain, buys tokens that give economic exposure to shares of the company with that payment and locks them as the gift, all in one call. The sender gets a link.
- The friend opens the link, signs in with an email or Google, and the stock tokens go to a wallet made for them on the spot.
- Moi runs on two chains, Base and BNB Chain. Since 30 November 2026 each chain's new gifts go into a new vault, live on its main network with real tokenized stocks. The first vaults keep serving the gifts made before then.

## Live deployments

A gift's chain is the one the sender picks, and every gift link names it. Neither chain is the default. New gifts go into the new vaults, and each link to an older gift still opens its gift in the first vault.

| Chain | Vault | Address | Source | Deployed |
|---|---|---|---|---|
| Base, chain id 8453 | B20GiftVault, new gifts since 30 November 2026 | [`0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265`](https://basescan.org/address/0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265) | [Sourcify, exact match](https://repo.sourcify.dev/8453/0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265) | 28 November 2026, block 63,365,868 |
| BNB Chain, chain id 56 | BStockGiftVault, new gifts since 30 November 2026 | [`0x550B6Daa1559D044440dCb64403047698B7fDB37`](https://bscscan.com/address/0x550B6Daa1559D044440dCb64403047698B7fDB37) | [Sourcify, exact match](https://repo.sourcify.dev/56/0x550B6Daa1559D044440dCb64403047698B7fDB37) | 28 November 2026, block 136,219,175 |
| Base, chain id 8453 | GiftVault, the first vault | [`0xf97e6c5e16233092a566a619c5e74F2303139C74`](https://basescan.org/address/0xf97e6c5e16233092a566a619c5e74F2303139C74) | [Sourcify, exact match](https://repo.sourcify.dev/8453/0xf97e6c5e16233092a566a619c5e74F2303139C74) | 25 November 2026, block 61,980,240 |
| BNB Chain, chain id 56 | GiftVault, the first vault | [`0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C`](https://bscscan.com/address/0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C) | [Sourcify, exact match](https://repo.sourcify.dev/56/0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C) | 7 October 2026, block 126,281,406 |
| Base Sepolia, chain id 84532 | GiftVault, practice gifts | [`0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa`](https://sepolia.basescan.org/address/0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa) | [Sourcify, exact match](https://repo.sourcify.dev/84532/0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa) | 16 November 2026, block 59,415,901 |

Both new vaults were deployed in one transaction each: [`0x4a33746a...b39d511`](https://basescan.org/tx/0x4a33746a2b6b45f54073ccf3a79f4c2865b673115a73a53c95fa4cdefb39d511) on Base and [`0x3abb7fe6...ca177f4b`](https://bscscan.com/tx/0x3abb7fe62dad26f25b136e384520d2fff54086e6a4cf9b54f2d31d68ca177f4b) on BNB Chain. Neither takes a gift that would expire after 30 June 2027, 23:59:59 UTC.

The wallets Moi runs, which are also on the published list in [chains/team-wallets.json](chains/team-wallets.json):

| Role | Base | BNB Chain |
|---|---|---|
| Owner of every vault: can pause new gifts, stop the approver, schedule a new one 48 hours ahead and edit the stock list. Cannot move a gift | [`0x96E854aBDdc5C618ca843956d1303017b586aB75`](https://basescan.org/address/0x96E854aBDdc5C618ca843956d1303017b586aB75) | [`0x96E854aBDdc5C618ca843956d1303017b586aB75`](https://bscscan.com/address/0x96E854aBDdc5C618ca843956d1303017b586aB75) |
| Approver of the new vault: signs Moi's OK for every purchase and the approval every opening needs. Holds no money | [`0x00C6131dFbC2329164A8253953C785f491E411B9`](https://basescan.org/address/0x00C6131dFbC2329164A8253953C785f491E411B9) | [`0x0e07D888f6D2F7fF69c68282b3202EAfC707A39a`](https://bscscan.com/address/0x0e07D888f6D2F7fF69c68282b3202EAfC707A39a) |
| Relayer, for both vaults on its chain: sends relayed purchases, every claim, hand-backs and refunds, and pays their fees, so the friend pays nothing | [`0x848f950e3a61c9504b1dFC623fd2cC8731Dfb283`](https://basescan.org/address/0x848f950e3a61c9504b1dFC623fd2cC8731Dfb283) | [`0x93596EBf4e4B3ACEAb8Af2B4FeA6157e3F7fb7A9`](https://bscscan.com/address/0x93596EBf4e4B3ACEAb8Af2B4FeA6157e3F7fb7A9) |
| Approver of the first Base vault: signs the approval a claim there needs | [`0x7C08587822e001862E7Ac40101A5a2C46074b9da`](https://basescan.org/address/0x7C08587822e001862E7Ac40101A5a2C46074b9da) | Not used. The first BNB Chain vault takes claims from its relayer only |
| Deployer | [`0x6bBB058Aacd776F7F073b1abEcE89720B8465A5E`](https://basescan.org/address/0x6bBB058Aacd776F7F073b1abEcE89720B8465A5E), no power over either vault now | [`0x69F1Cc47f7969dC8E2B0b1369059591A674FB15f`](https://bscscan.com/address/0x69F1Cc47f7969dC8E2B0b1369059591A674FB15f) |

The giftable stocks are read from each vault with `listedTokens()`. On Base there are ten, Coinbase tokenized stocks (B20 tokens): AAPL, AMZN, GOOGL, META, MSFT, MSTR, NVDA, SNDK, SPCX and TSLA. On BNB Chain there are nine bStocks: AAPLB, NVDAB, TSLAB, MSFTB, AMZNB, GOOGLB, METAB, SPYB and QQQB. Moi buys seven of them: SPYB and QQQB are listed in the new vault but not sold, because there is no second price to check Binance's against yet. Every token address is on the [contracts page](https://moigift.site/docs/contracts).

### Live proof

On 30 November 2026 the founder's own wallet made the first real gifts in both new vaults through the site, at $1 each, and every dollar went into its gift. On each chain one gift was opened and another handed back. Every wallet in these runs is on the team list, so the proof page does not count them as people.

| Chain | What happened | Transaction | Gas used |
|---|---|---|---|
| Base | Gift 1 bought and made in one transaction, block 64,270,965 | [`0x13482885...71efa37`](https://basescan.org/tx/0x134828854da1e919d236e6f1066ed467d6769744bafafc87f0ac1f43271efa37) | 686,646 |
| Base | Gift 1 opened, sent and paid for by Moi's relayer | [`0x8efb9eef...280a616`](https://basescan.org/tx/0x8efb9eef18399845b1b7ba1bb265b0a846ab7f5dd79de4c3ae8134e3b280a616) | 126,680 |
| Base | A gift handed back to its sender by Moi's relayer | [`0xee3c74dc...ffff6aad`](https://basescan.org/tx/0xee3c74dc4e33088075ce869d6b47363895c35d2e7d28024feef9dbe1ffff6aad) | 76,149 |
| BNB Chain | Gift 1 bought and made in one transaction, sent privately by Moi's relayer through 48 Club | [`0x718d0f01...a6381fc6b5`](https://bscscan.com/tx/0x718d0f01c5e8a97e4c32b2527767bec8e460950caba051539ad1c5a6381fc6b5) | 756,251 |
| BNB Chain | Gift 1 opened, sent and paid for by Moi's relayer | [`0x16cbc9f8...f53648a93404`](https://bscscan.com/tx/0x16cbc9f845065762a65f99351a44be402416f89ad781b23b86d1f53648a93404) | 151,270 |
| BNB Chain | A gift handed back to its sender by Moi's relayer | [`0x8f28ab16...0240a39b33db`](https://bscscan.com/tx/0x8f28ab167b9c5acee72e0e72e45b0240a39b33db6204ff3ce59f61997011d5f7) | 111,728 |

Base's own Builder Code checker credited the Base purchase, the opening and the hand-back to Moi. On 1 December 2026 the founder's wallet also closed a $2 drop for two people on Base with its own transaction, [`0xafcf4c76...51669ef8f`](https://basescan.org/tx/0xafcf4c768a0d03b0e526e07672b98ed11ffe134a0df01de9c231bcf51669ef8f). Still not run with real money: a brand-new passkey wallet paying through Coinbase's paymaster. It is built and tested in code.

The first vaults each had a gift made and opened on their main network before the new vaults went up:

| Chain | What happened | Transaction | Mined (UTC) |
|---|---|---|---|
| Base | Gift 1 made in one transaction carrying four calls: approve USDC, swap 1 USDC for NVDAc on Aero, approve the vault, `createGift` | [`0xbfe7bdc9...c80518`](https://basescan.org/tx/0xbfe7bdc917783e710b583c96438cba8e14c38c7685e13095dd844cd432c80518) | 25 November 2026, 06:23:06 |
| Base | Gift 1 opened with an email sign-in, 28 minutes 20 seconds later, with Moi's relayer paying the fee | [`0x540c4f8c...e2de8`](https://basescan.org/tx/0x540c4f8ccaf9c1fa33c9f768e4ace09ccd411c8ecf0a490921b26374992e2de8) | 25 November 2026, 06:51:26 |
| BNB Chain | Gift 15 made in one wallet confirmation | [`0x87392d17...c98a447`](https://bscscan.com/tx/0x87392d1748ab6843a1608a1fd9630a0928633117f2601a2b160b37bfcc98a447) | 27 November 2026, 04:11:17 |
| BNB Chain | Gift 15 opened 51 seconds later, with Moi paying the fee | [`0x7427e98e...f65c96`](https://bscscan.com/tx/0x7427e98e372f70a34c72b33ca50bdd6d7626cb0ffca91fb23c3f9d7850f65c96) | 27 November 2026, 04:12:08 |

Read the vaults yourself. You need [Foundry](https://getfoundry.sh)'s `cast` and no keys. These calls only read, and the answers below were read on 30 November 2026.

```sh
cast call 0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265 "approver()(address)" --rpc-url https://mainnet.base.org
cast call 0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265 "owner()(address)" --rpc-url https://mainnet.base.org
cast call 0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265 "serviceEnd()(uint64)" --rpc-url https://mainnet.base.org
cast call 0x550B6Daa1559D044440dCb64403047698B7fDB37 "approver()(address)" --rpc-url https://bsc-dataseed.bnbchain.org
cast call 0x550B6Daa1559D044440dCb64403047698B7fDB37 "stockCodehash()(bytes32)" --rpc-url https://bsc-dataseed.bnbchain.org
cast call 0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C "relayer()(address)" --rpc-url https://bsc-dataseed.bnbchain.org
```

```text
0x00C6131dFbC2329164A8253953C785f491E411B9
0x96E854aBDdc5C618ca843956d1303017b586aB75
1814399999 [1.814e9]
0x0e07D888f6D2F7fF69c68282b3202EAfC707A39a
0xdf946913977a2ed76735b4b2e66f2272d1a76af911c4e520655888c9e32269f9
0x93596EBf4e4B3ACEAb8Af2B4FeA6157e3F7fb7A9
```

`serviceEnd()` is 30 June 2027, 23:59:59 UTC. `stockCodehash()` is the fingerprint of the bStock code, fixed in the BNB Chain vault at deployment: no token without it can be listed. `nextGiftId()` on any vault is the number the next gift will get, so it rises as people send. The [proof docs](https://moigift.site/docs/proof) have more reads, including one that shows a gift's state.

## Overview

Moi lets you give someone their first stock. You pick a company and an amount in dollars, and your own wallet pays. The vault buys tokens that give economic exposure to shares of that company and locks them as the gift in the same call. You get a link to send however you like. Your friend opens it with an email address or a Google account, and the tokens go into a wallet made for them on the spot. Your friend never has to know what a wallet is.

The tokens come from other companies, not from Moi. Each issuer says it holds the real shares behind its tokens, and what rights a token carries is set by its issuer. Moi is not investment advice, and gifts are not available to people in the places each chain's rules exclude, which the [Base](https://moigift.site/docs/base) and [BNB Chain](https://moigift.site/docs/bnb-chain) pages list.

| | Giving a stock today | Giving a stock with Moi |
|---|---|---|
| What the giver needs | A brokerage account | A wallet holding USDC (Base) or USDT (BNB Chain). On Base a little ETH for the fee, unless Moi pays it. On BNB Chain Moi sends the purchase and pays its fee |
| What the friend needs | A brokerage account of their own | An email address or a Google account |
| How the stock moves | A transfer between the two accounts | A link. The vault pays the shares to the wallet made behind the friend's sign-in |
| Fee for the friend | Depends on the brokers | None. Moi's relayer pays the network fee, within a daily limit Moi sets |
| Checks on the friend | Each broker's identity checks | Moi checks the place the request comes from, the sign-in and one share per person, and asks the friend to declare they are not in a blocked place. This is not an identity check |
| If the friend never opens it | Depends on the brokers | The shares go back to the sender after the gift runs out. The sender can also take a gift back, or close a drop, at any time while it waits |
| Record | Broker statements | Public. Every opening is an event in the vault, counted on the proof page |

What Moi never does:

- Moi never holds the money in a gift. The payment goes from the sender's wallet into the vault, which spends it on the stock in the same call, and the shares sit in the vault, where anyone can look.
- The vault has no function that sends a gift's shares anywhere except to the person who opens it or back to the sender. Not even the owner can move them, and the contract cannot be upgraded.
- Moi cannot open your link for you. The key is in the part of the link after the `#` sign, which a browser never sends to a server.

## Features

### For the person sending

- One form, the same on both chains: pick the chain, the stock, an amount, one friend or a group, an optional note, and how long the gift waits (1, 7, 30 or 90 days).
- A drop is one link for 2 to 500 people, each getting an equal share once, up to $1,000 in all and at least $1 a person. A gift for one friend is $1 to $100.
- The price shows before any wallet opens: at least how many shares each person gets, 98 percent of Moi's price. The purchase refuses to buy less than 99 percent of the price at Send. If the price falls below the figure shown, the page prices the gift again and says so.
- The vault buys the stock in the same call that makes the gift, so the stock never sits in the sender's wallet halfway. Everything the purchase buys goes into the gift, unspent dollars go back, and on a drop a tiny remainder that does not split evenly goes back too.
- On Base the purchase goes through Aero's router, fixed in the vault's code, in the one pool listed for the stock, which is part of what Moi signs. It must deliver at least 99 percent of Moi's quote, move the price no more than 2 percent, and sit within 5 percent of a Chainlink price that is fresh within 24 hours, or 96 hours across a closed market.
- On BNB Chain the purchase goes through Binance's trading contract with route bytes Moi decoded, checked and tried out. Topaz CL pools are taken only from their pinned factory, routes built on a trading desk's signed quote are refused, and Binance's price must sit within 5 percent of Chainlink's. Every BNB purchase is sent privately by Moi through 48 Club, never the public mempool, so trading bots cannot trade around it.
- Few wallet prompts. On Base: a free signature proving the wallet, then the payment, as one batch, or as a free USDC signature that Moi sends, or as two transactions. On BNB Chain, up to three: an exact approval of this gift's USDT to Permit2 (well under a cent, skipped if already allowed), the free proof and a free payment signature. Moi then sends and pays.
- A person with no wallet can press **I'm new: make me a wallet** on Base. It opens Base's passkey wallet, secured by a face or fingerprint, and Moi pays that wallet's network fee through Coinbase's paymaster when its daily sponsorship limit allows.
- The gift's key is made in the sender's browser and saved there before the wallet is asked for anything, so a closed tab never loses a gift. The browser checks Moi's order against what the sender chose before the wallet sees it.
- A note travels with the gift. A note to one friend is sealed on the sender's device with a key derived from the link, so only someone holding the link can read it. A note on a drop is public, and the send page says so.

### For the friend

- Open the link, sign in with an email code or Google, tick the declaration, press **Open my gift**. Privy makes the wallet behind the sign-in. There is no app, no seed phrase and no fee.
- One share of a drop per person. Moi's server gives a short approval only after checking the place, the declaration, the sign-in and the gift's value, and Moi's relayer sends the claim and pays.
- The page says "It's yours." only after it has read the vault's own record of the payment, never on a server's word alone.
- The key stays in the tab. The page takes it out of the address bar at once, and the sign-in code loads only after that.
- A gift to one friend has a hand-back button on both chains, which returns it to the sender with no sign-in. Moi pays that fee for a gift worth at least 50 cents a person.

### For getting a gift back

- The sender's wallet can take back a gift to one friend at any time before it runs out, with no key, and can close a drop at any time.
- Whoever holds the link can hand a gift to one friend back.
- After a gift runs out, any wallet can return it, and a daily job on each chain does it on its own for gifts worth at least 50 cents a person: Base at 03:00 UTC, up to 50 a run, and BNB Chain at 03:10 UTC, up to 20 a run.
- Every return pays the sender stored in the gift, never another address, and works while the vault is paused or its approver is stopped.
- Gifts in the first BNB Chain vault come back with one button on Your gifts once they have run out.

### For keeping gifts safe

- Every purchase OK Moi signs is logged before it leaves the server. A daily purchase alarm, run after each keeper, reads every purchase each new vault recorded. A purchase Moi never signed raises it, and from then on Moi approves no purchase and no opening on that vault until a person checks and clears it. The daily job then fails loudly.
- If Moi's signing key is ever stolen, the owner can stop the approver with one call. That halts every opening at once and never stops a way back.
- Each new vault's approver key is its own, and a chain's new-vault routes refuse to start unless the key, its setting, the deploy record and the vault's `approver()` agree.

### For anyone checking

- The [proof page](https://moigift.site/proof) counts the people who got a stock token through Moi, read from every vault's own events with the team's wallets left out. It also shows each vault's holdings next to what its open gifts owe, and links every opening's transaction.
- The [docs](https://moigift.site/docs) live inside the site: fifteen pages, from a first send to the contract functions.
- BNB Chain has a sender agent, `moi`, a command line tool that drives the Binance Agentic Wallet to buy a stock as a gift under limits set in the Binance app. It buys every gift through Moi's BNB Chain buy routes into the new vault, with two free signatures and an approval of exactly the gift's USDT only when Permit2 may not yet spend it, and it can take an unopened gift back. [The agent page](https://moigift.site/docs/sender-agent) has the commands.
- The source of all five vaults is verified on Sourcify as an exact match.

## How it fits together

One gift from the sender's click to the friend's wallet, in a new vault. It is the same on both chains, and the table on the [how a gift works](https://moigift.site/docs/how-a-gift-works) page names where they differ.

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

The parts. Moi is one Next.js site. The new vaults share one server core with one adapter per chain, and the two chains share one store in which every key names its chain and its vault.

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

The code, as packages. An arrow means a part imports and runs code from the next. The first vaults' own server code, in `chains/base/core` and `chains/bnb/core`, still serves the gifts made in them and is drawn in [ARCHITECTURE.md](ARCHITECTURE.md).

```mermaid
flowchart TB
  web["apps/web: pages and API routes"]
  wiring["apps/web/src/server/escrow: route wiring, boot checks, purchase alarm"]
  escrow["chains/escrow/core: claim gate, approver, purchase OK, payer proof, links, keeper"]
  baseEsc["chains/base/core escrow: Base adapter, quote, purchase calls, relayer, keeper"]
  bnbEsc["chains/bnb/core escrow: BNB adapter, route quote and check, private send, relayer, keeper"]
  baseCore["chains/base/core: store, rate limits, sign-in, price feeds, Builder Code"]
  bnbCore["chains/bnb/core: Binance Web3 API client, stock list"]
  vaultCore["chains/vault-core: GiftEscrow.sol"]
  baseVault["chains/base/contracts: B20GiftVault.sol"]
  bnbVault["chains/bnb/contracts: BStockGiftVault.sol"]
  web --> wiring
  web --> escrow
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

[ARCHITECTURE.md](ARCHITECTURE.md) explains each part and lists the exact reads and writes the site makes on each chain, and [chains/vault-core/ARCHITECTURE.md](chains/vault-core/ARCHITECTURE.md) every function of the new vaults.

## The two-minute judge path

You need a wallet that holds $1 of USDC on Base or USDT on BNB Chain. On Base Moi pays the network fee when the wallet holds under 0.0002 ETH. On BNB Chain the wallet needs a little BNB for the approval each gift may ask for. If you have none, skip to the drop link below.

1. Open [moigift.site](https://moigift.site) and press **Send a stock**.
2. Under "The stock" the page says "Pick the chain you will pay from." Press **Base** or **BNB Chain**. Neither is preselected. Pick any stock.
3. Type `1` in the amount box. The least a gift can cost is $1. Leave it set to one friend. The page shows at least how many shares the gift holds, before any wallet opens. Tick the declaration, then press **Use my wallet** on Base or **Connect a wallet** on BNB Chain and connect.
4. When the page says "This gift checks out.", press **Send this $1 gift** and answer your wallet: twice on Base, up to three times on BNB Chain. When the page says "Your gift is ready.", press **Show**, then **Copy the link**.
5. Open a private window and paste the link. Press **Sign in to open it**, sign in with an email code, tick the declaration and press **Open my gift**. The page says up to two minutes and then "It's yours."
6. Open [moigift.site/proof](https://moigift.site/proof). Within about a minute your opening is in the count and in the list of openings, with a link to its transaction.
7. Open [moigift.site/docs](https://moigift.site/docs) and read the sidebar: Overview, Getting started, New to crypto, Send a gift, Open a gift, Your gifts, How a gift works, Base, BNB Chain, Proof, Security, Contracts and addresses, API, Sender agent, FAQ.

No wallet or no dollars: skip steps 1 to 4. Open the judge drop link and carry on from step 5.

```text
JUDGE DROP LINK (placeholder): the real link goes only in the submission form, never in this repository.
```

## Quick start for developers

You need Git, Node 22 or newer with npm, and Foundry for the contracts. The counts below were run on Node 26.7.0, npm 11.19.0 and forge 1.8.6. On Windows, run every command in this section in Git Bash, which comes with [Git for Windows](https://gitforwindows.org): the library installs are shell scripts, and Foundry's installer supports Git Bash.

Install Foundry with its own installer, as [getfoundry.sh](https://getfoundry.sh/introduction/installation) describes, then pin forge to 1.8.6, the version these counts used:

```sh
curl -L https://foundry.paradigm.xyz | bash
export PATH="$PATH:$HOME/.foundry/bin"
foundryup --install 1.8.6
forge --version
```

The installer copies `foundryup` into `~/.foundry/bin` and does not change your shell settings, so the second line puts that folder on your PATH for this terminal. Add the same line to `~/.bashrc`, or `~/.zshrc` on zsh, so new terminals find `forge` too. The last line should print `forge Version: 1.8.6` first. A plain `foundryup` installs the latest stable release instead.

Then clone the repository, install the packages, build the contracts and run the TypeScript suites. On Windows, a very deep folder path can make `install-deps.sh` stop with "cannot write keep file": clone near the root of a drive, or run `git config --global core.longpaths true` first.

```sh
git clone https://github.com/ramakrishnanhulk20/Moi.git
cd Moi
npm ci
(cd chains/base/contracts && sh install-deps.sh && forge build)
(cd chains/bnb/contracts && sh install-deps.sh && forge build)
(cd chains/vault-core && sh install-deps.sh)
npm test
```

Each line in brackets runs in its own folder and leaves you in the repository root. `install-deps.sh` installs the pinned Solidity libraries (OpenZeppelin Contracts v5.7.0 and forge-std v1.17.0, and for Base also `base-std`) into an ignored `lib` folder beside it. Both builds come before `npm test` because three test files, two for Base and one for BNB Chain, compare the server's copy of a vault's ABI with the compiled contract, and fail, rather than skip, when the compiled file is missing. Every forge command in `chains/base/contracts` warns ``Found unknown `base` config for profile `denim` defined in foundry.toml``, and that is expected: the `denim` profile belongs to Base's own build of forge, `base-forge`, which reads `base = true` as Base's Denim token rules, and standard forge skips the key and builds the same bytes. `npm test` runs every TypeScript suite: the site, both chains' server code, the new vaults' shared server code and the BNB Chain sender agent. It needs no `.env` and no network.

The contract tests, from the repository root:

```sh
(cd chains/base/contracts && FOUNDRY_PROFILE=unit forge test --match-path "test/unit/*")
(cd chains/bnb/contracts && forge test)
(cd chains/vault-core && forge test)
```

The Base run is the unit profile and works offline, and so does the vault-core run, which tests `GiftEscrow.sol`, the contract both new vaults are built on. The BNB Chain run includes 21 fork tests and 19 attack tests that read BNB Chain mainnet, so it needs a network connection. It skips one suite, the new vault's fork tests in `test/fork/v3/BStockGiftVaultFork.t.sol`, because they buy through Binance's real trading contract with call data that is only good for about 30 seconds and so cannot be kept in the repository. Forge lists that suite as one skipped `setUp()`, with the command to run instead. From the repository root, after `npm ci`:

```sh
node chains/bnb/contracts/script/run-fork.mjs
```

It needs no `.env` and no keys, and it sends nothing. It first asks a Moi site on `localhost:3010` for fresh call data. With no site running, it replays the real router call of BNB Chain gift 15 (1 USDT into NVDAB) with a new deadline and half the original minimum, since that minimum was set at 27 November's price. It then forks the latest block, runs both suites in `test/fork/v3`, and writes forge's output and a record of which routes ran to `chains/bnb/contracts/out/fork-run`.

Every step above, from installing Foundry to `run-fork.mjs`, was run in a fresh clone with no `.env` on 2 December 2026, and every suite passed the first time.

To run the site, copy `.env.example` to `.env` at the repository root, fill in the settings below, and run:

```sh
npm run dev
```

The site is then at http://localhost:3000. Never commit `.env`. The tests do not read it. With no `.env` at all the site still starts: in a fresh clone on 27 November 2026 `/`, `/send`, `/proof`, `/docs` and `/docs/contracts` answered 200, while `/api/base/stocks` answered 500 and `/api/stocks` answered 503 until their settings were added.

| Name | What it is for | Where you get it |
|---|---|---|
| `NEXT_PUBLIC_PRIVY_APP_ID` | The Privy app that signs the friend in. Public, 25 letters and digits. | Create an app at [dashboard.privy.io](https://dashboard.privy.io). Switch on Email, Google, and "Return user data in an identity token". Allow `http://localhost:3000` while you develop. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | The store both chains share: claim records, locks, nonces, rate limits, the log of signed purchase OKs and the purchase alarm. Server only. | A free Redis database at [upstash.com](https://upstash.com). Use its REST URL and token. |
| `BASE_MAINNET_RPC`, `BASE_MAINNET_RPC_FALLBACK` | Base mainnet nodes. `BASE_MAINNET_RPC` alone serves the stock list. The new Base vault's routes and BNB Chain's second price read Base through them. | Any Base node provider. No single free endpoint serves everything: Coinbase's node refuses simulations and `https://mainnet.base.org` refuses event lookups, so put one in each setting. |
| `BASE_SEPOLIA_RPC` | A Base Sepolia node for practice gifts and the live proofs. | Any Base Sepolia node provider. |
| `BASE_VAULT_APPROVER_KEY`, `BASE_VAULT_APPROVER`, `BNB_VAULT_APPROVER_KEY`, `BNB_VAULT_APPROVER` | Each new vault's own approver key and its public address. The key signs Moi's OK for a purchase and the approval for an opening, as typed messages only, and holds no money. Server only. | A new key for each vault, never used for anything else. The address must be the vault's `approver()` and the one in its deploy record, or that chain's new-vault routes refuse to start. |
| `BASE_MAINNET_APPROVER_KEY`, `BASE_MAINNET_RELAYER_KEY` | The server's two Base mainnet keys. The approver signs claims in the first Base vault and holds no money. The relayer sends relayed purchases, claims, hand-backs and refunds for both Base vaults and pays their fee. | New wallets you make for this, each with one job. The server refuses to start if a key does two jobs. Keep a small amount of ETH on Base in the relayer only. |
| `BASE_MAINNET_DEPLOYER_KEY`, `BASE_MAINNET_DEPLOYER_ADDRESS`, `BASE_MAINNET_OWNER_ADDRESS`, `BASE_MAINNET_APPROVER_ADDRESS`, `BASE_MAINNET_RELAYER_ADDRESS` | Used only to deploy your own Base vault. The owner is an address, never a key. | New wallets you control, each a different one. |
| `SEPOLIA_DEPLOYER_KEY`, `SEPOLIA_APPROVER_KEY`, `SEPOLIA_RELAYER_KEY`, `SECURITY_TESTNET_KEY` and their `_ADDRESS` settings | Base Sepolia keys for the live proofs and the attack run. Throwaway wallets. | New wallets funded with free Base Sepolia test ETH from a public faucet. |
| `SEPOLIA_APPROVER_NEXT_KEY`, `SEPOLIA_APPROVER_NEXT_ADDRESS` | Read only by the Base Sepolia attack run, `sh chains/base/security/run-sepolia-attacks.sh`, from its `delay-start` phase on: the approver a throwaway rotation vault switches to, which proves the 48-hour approver delay live. It signs approvals and needs no ETH. The site and the tests never read either, so most people leave both empty. | A new throwaway wallet of its own. The run refuses it if it is also the deployer, the approver or the security wallet. |
| `IDENTITY_HASH_KEY` | The key that turns a sign-in account into the hash the store keeps. 0x and 64 hex characters. Server only. | Make one with `node -e "console.log('0x'+require('crypto').randomBytes(32).toString('hex'))"`. |
| `RELAYER_MAX_FEE_PER_GAS_WEI`, `RELAYER_DAILY_CAP_WEI`, `BASE_MAINNET_RELAYER_MAX_FEE_PER_GAS_WEI`, `BASE_MAINNET_RELAYER_DAILY_CAP_WEI` | Optional limits on what each Base relayer pays. Whole wei. Defaults are 0.5 gwei, and a daily cap of 0.01 ETH on Sepolia and 0.005 ETH on mainnet. | You choose them. |
| `CRON_SECRET` | The secret Vercel sends when it runs the two daily jobs, Base's and BNB Chain's. At least 16 characters. | Set it in the Vercel project, not in `.env`. |
| `CDP_PAYMASTER_URL`, `PAYMASTER_DAILY_GIFTS_PER_SENDER`, `PAYMASTER_DAILY_GIFTS_TOTAL` | Optional. Lets a Base passkey wallet send a gift with no ETH. The URL holds Moi's key, so it is server only. Blank means no sponsorship. The limits default to 5 and 200. | The CDP Portal, under Onchain Tools, Paymaster, for the Base mainnet URL. |
| `OC_API_KEY`, `OC_SECRET_KEY` | Moi signs every Binance Web3 API request with these: prices, quotes and the route bytes of every BNB Chain purchase. | The Binance Web3 API developer portal at [web3.binance.com/en/dev-portal](https://web3.binance.com/en/dev-portal). |
| `DEPLOYER_PRIVATE_KEY`, `RELAYER_PRIVATE_KEY` | BNB Chain keys. The deployer deploys a vault and is the test sender in scripts. The relayer sends purchases, claims, hand-backs and refunds for both BNB Chain vaults and pays their fee. | Two new wallets. Fund the deployer with a little BNB and USDT, the relayer with a little BNB. |
| `MOI_RELAYER_ADDRESS`, `MOI_OWNER_ADDRESS`, `MOI_VAULT_ADDRESS` | The relayer's public address, the address that will own the vault, and the first BNB Chain vault, `0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C`. | Your own addresses. The vault address is printed by `chains/bnb/contracts/deploy.sh`. |
| `BSC_RPC_URL` | Optional. A BNB Smart Chain node, https. The relayer sends through it, and the purchase alarm reads each purchase's receipt from it. | Any BNB Chain node provider. Blank uses `https://bsc-dataseed.bnbchain.org`. |
| `BNB_HISTORY_RPC`, `BNB_LOGS_RPC` | Required for the new BNB Chain vault's routes, https only: nodes that answer old state and old events back to that vault's deploy block. Each gift's value at creation and the alarm's gift counter are read from the first, and the alarm reads every purchase event from the second. The routes refuse to start until both prove it. The proof count also reads BNB Chain claim events from `BNB_LOGS_RPC`. | NodeReal's BSC endpoint at [nodereal.io](https://nodereal.io) answers both. |
| `BNB_PRIVATE_RPC` | Required for BNB Chain purchases: every purchase is sent through it, never the public mempool, and purchases are refused while it is empty. https only. | 48 Club's privacy RPC, `https://rpc.48.club`, documented at [docs.48.club/privacy-rpc](https://docs.48.club/privacy-rpc). |
| `BNB_ESCROW_RELAYER_DAILY_CAP_WEI` | Optional. The most the BNB relayer may spend on the new vault's sends in one UTC day. Blank means 0.01 BNB. | You choose it. |
| `MOI_RELAYER_MAX_GAS_PRICE_WEI`, `MOI_RELAYER_DAILY_CAP_WEI` | Optional limits on the BNB relayer. Defaults are a 3 gwei ceiling on every send, and 0.002 BNB a day for the first vault's claims. | You choose them. |
| `MOI_PUBLIC_ORIGIN`, `MOI_SERVER_ORIGIN` | The site address printed in gift links, and the Moi site whose BNB Chain buy routes the sender agent buys every gift through. https in production. | Your site address. |
| `ETHERSCAN_API_KEY` | Read only by `chains/bnb/contracts/verify.sh`. | [etherscan.io/myapikey](https://etherscan.io/myapikey). The BscScan step needs a paid plan, and Sourcify needs no key. |
| `MOI_JUDGE_SEED`, `MOI_JUDGE_POOL`, `MOI_JUDGE_COUNT`, `MOI_JUDGE_STOCK`, `MOI_JUDGE_USD_EACH`, `MOI_JUDGE_START`, `MOI_JUDGE_CODE` | The judge-gift scripts for BNB Chain, which pre-fund gifts for judges. | A secure random 32-byte seed, and values you choose. `.env.example` explains each. |
| `MOI_ALLOW_MEMORY_STORE`, `MOI_DEV_COUNTRY`, `MOI_DEV_ALLOW_UNKNOWN_COUNTRY`, `PORT` | Local development only: run without Upstash in one process, the country a local request claims, and the port for `npm run serve --workspace=@moi/bnb`. | You choose them. |
| `MOI_WRAP_PRICE_USD`, `MOI_PAYOUT_ADDRESS` | Read only by `npm run check:b402 --workspace=@moi/bnb`, a check of the retired wrap payment. The server reads neither. | You choose them. |

`.env.example` holds the same names with the comments that explain each.

The sender agent installs separately. Put `MOI_SERVER_ORIGIN`, `MOI_PUBLIC_ORIGIN` and, if you like, `BSC_RPC_URL` in `.env`, install the Binance Agentic Wallet command line with `npm install -g @binance/agentic-wallet@1.10.0`, and run `npm run moi -- status`. The agent has no vault setting: it always uses the new BNB Chain vault named in its deploy record. Its first real gift, BNB Chain gift 4 on 1 December 2026, was bought for 1 USDT through Moi's private sender ([transaction](https://bscscan.com/tx/0xb9a64f5ef3e9add5110636340bf27fa92050afb370d69bde48206f845e213153)) and opened with an email sign-in ([transaction](https://bscscan.com/tx/0xbd8977e19f011d4f5b9c487a6d27f128052950b4c1bff0690abb6553a770cc08)), both by team wallets.

## API

Moi's pages talk to these routes, and you can too. Paths are relative to the site's address. [The API page](https://moigift.site/docs/api) has every request body, answer and error code.

| Chain | Route | What it does |
|---|---|---|
| Both | `POST /api/base/buy-price`, `POST /api/bnb/buy-price` | The price of a gift in the new vault before any wallet opens. Signs and stores nothing. |
| Both | `POST /api/base/buy-challenge`, `POST /api/bnb/buy-challenge` | The free message the paying wallet signs to prove it is the sender's. |
| Both | `POST /api/base/buy-quote`, `POST /api/bnb/buy-quote` | Prices the purchase at one block, has the vault's approver sign its OK, and hands back what the wallet sends or signs. 12 a minute per address. |
| Both | `POST /api/base/buy-relay`, `POST /api/bnb/buy-relay` | Moi's relayer sends a purchase the payer signed for, privately through 48 Club on BNB Chain. |
| Both | `POST /api/base/claim`, `POST /api/bnb/claim` | Checks a claim, signs an approval, then relays the claim or hands the approval back. On Base, a body with a `vault` field goes to the new vault and one without to the first. |
| Both | `POST /api/base/decline`, `POST /api/bnb/decline` | Hands a gift to one friend back to its sender, relayed by Moi. |
| Both | `POST /api/base/wallet-challenge`, `POST /api/bnb/wallet-challenge` | Starts the outside-wallet path of a claim with a one-time message to sign. |
| Both | `GET /api/base/keeper`, `GET /api/bnb/keeper` | Each chain's daily job: refunds, then the purchase alarm. Only the platform's schedule may call them. |
| Base | `GET /api/base/stocks` | The ten stocks a gift can hold, with prices. Cached 30 seconds. |
| Base | `POST /api/base/send` | The first Base vault's send: prices a gift and returns the four calls to sign. Used now only to finish a gift a browser started there. |
| Base | `POST` and `GET /api/base/paymaster` | Fee sponsorship for a Base passkey wallet's gift. |
| BNB Chain | `GET /api/bnb/stocks` | The new vault's listed stocks with prices, and whether Moi buys each. Cached 30 seconds. |
| BNB Chain | `GET /api/stocks`, `POST /api/quote`, `GET /api/gift/{id}`, `POST /api/claim` | The first BNB Chain vault's routes: its stocks, a checked swap, a gift's public facts, and a claim Moi's relayer pays for. |
| BNB Chain | `POST /api/wrap/{id}` | Retired. Answers 410 `wrap_retired` and takes no payment. |
| Both | `GET /api/proof` and `GET /api/proof/details` | The proof count for every vault on every chain Moi is live on. Cached 30 and 60 seconds. |

The routes under `/api/base` and `/api/bnb` take JSON of at most 16,384 bytes. A refusal is `{ "kind": "refused", "code": "rate_limited" }` with a fixed code. The first BNB Chain vault's routes answer `{ "ok": true, ... }` or `{ "ok": false, "error": "<code>" }`, take bodies of at most 8 KB, and allow each client 30 POST and 120 GET requests a minute. No answer ever carries text from a server, a wallet or a chain.

Try the public reads (no output is pasted here, because the answers move):

```sh
curl https://moigift.site/api/base/stocks
curl https://moigift.site/api/bnb/stocks
curl https://moigift.site/api/proof
```

## Test results

These ran on 2 December 2026 in a fresh clone, following the quick start above, with Node v26.7.0, npm 11.19.0 and forge 1.8.6. Each block below is the command, then the summary lines of its run exactly as printed.

```text
npm test
> @moi/base@0.1.0 test
 Test Files  47 passed (47)
      Tests  1316 passed (1316)
> @moi/bnb@0.0.0 test
 Test Files  45 passed | 2 skipped (47)
      Tests  721 passed | 2 skipped (723)
> @moi/escrow@0.1.0 test
 Test Files  12 passed (12)
      Tests  424 passed (424)
> @moi/agent@0.0.0 test
 Test Files  9 passed (9)
      Tests  123 passed (123)
> @moi/web@0.1.0 test
 Test Files  67 passed (67)
      Tests  1782 passed (1782)

cd chains/base/contracts && FOUNDRY_PROFILE=unit forge test --match-path "test/unit/*"
Ran 6 test suites in 44.51s (61.66s CPU time): 166 tests passed, 0 failed, 0 skipped (166 total tests)

cd chains/bnb/contracts && forge test
Ran 14 test suites in 53.96s (210.18s CPU time): 210 tests passed, 0 failed, 1 skipped (211 total tests)

cd chains/vault-core && forge test
Ran 3 test suites in 47.91s (62.17s CPU time): 152 tests passed, 0 failed, 0 skipped (152 total tests)

node chains/bnb/contracts/script/run-fork.mjs
Ran 2 test suites in 24.19s (30.71s CPU time): 39 tests passed, 0 failed, 0 skipped (39 total tests)
```

That is 4,366 TypeScript tests and 528 contract tests passing in the plain runs, and 28 more in the BNB Chain fork run. The 2 skipped BNB core tests are fork tests: they run with `MOI_FORK_TESTS=1` and need `anvil` and a network connection. The 1 skipped BNB Chain contract entry is the new vault's fork suite, skipped whole in its `setUp()` until `run-fork.mjs` passes it real call data.

The 210 BNB Chain contract tests that pass in the plain run are 149 unit tests (79 for the first vault, 39 for the new vault and 31 edge cases for the new vault), 8 fuzz tests at 10,000 runs each, 8 reentrancy tests, 10 fork tests against the real NVDAB token, 11 fork tests of the new vault's deploy script, 19 attack tests on a fork of the live first vault, 3 test-vector checks and 2 invariant tests. The fork run adds the new vault's 28 fork tests against real BSC-USD, Binance's trading contract, Permit2 and the nine bStocks, and runs the 11 deploy tests again.

What these runs do not cover. The TypeScript suites run offline, so none touches a live network, a wallet or Privy's sign-in round trip. The Base contract run is the unit profile only: the Base fork tests and the invariant test in `chains/base/contracts/test/fork` and `test/invariant` were not part of it. The live proofs, the transactions above and the attack records below cover the chain side.

## Gas and cost in plain English

Moi charges no fee on either chain. What a gift in a new vault costs in network fees, from the receipts of the live runs on 30 November 2026:

| Action | Chain | Gas used | Fee paid | Who pays |
|---|---|---|---|---|
| Buying the stock and making the gift, one transaction | Base | 686,646 | 0.0000043 ETH, Base's data fee to Ethereum included | The sender's wallet here. Moi's relayer when the wallet signs a USDC payment instead |
| Opening a gift | Base | 126,680 | 0.00000076 ETH | Moi's relayer |
| Handing a gift back | Base | 76,149 | 0.00000046 ETH | Moi's relayer |
| Buying the stock and making the gift, one transaction | BNB Chain | 756,251 | 0.0000378 BNB | Moi's relayer, always |
| Opening a gift | BNB Chain | 151,270 | 0.0000076 BNB | Moi's relayer |
| Handing a gift back | BNB Chain | 111,728 | 0.0000056 BNB | Moi's relayer |

The BNB Chain transactions paid 0.05 gwei and the Base ones about 0.006 gwei. On BNB Chain the sender's wallet pays for an exact approval to Permit2 before each gift that needs one, about 46,000 gas, well under a cent. A purchase moves more gas than an opening because it swaps, checks the minimum and measures every balance it must leave untouched.

Moi's relayers limit what they spend. On BNB Chain every send has a 3 gwei ceiling, the new vault's sends share a daily cap of 0.01 BNB, and the first vault's claims keep their own 0.002 BNB a day, of which one sending wallet's gifts can use at most a tenth. On Base the default is a 0.5 gwei ceiling and 0.005 ETH a day on mainnet.

The first vaults cost this, from their own live proof transactions: a one-confirmation gift on Base used 697,286 gas and an opening 125,589, and on BNB Chain a one-confirmation gift used 577,414 gas and an opening 119,609.

## Project structure

```text
apps/web                     the site for both chains: pages, /docs, and the API routes
apps/web/content/docs        the fifteen docs pages
apps/web/src/server/escrow   the new vaults' route wiring, boot checks and purchase alarm
chains/vault-core            GiftEscrow.sol, the contract both new vaults are built on, its tests, architecture and threat model
chains/escrow/core           the new vaults' shared server code in TypeScript: claim gate, approver, purchase OK, payer proof, links, keeper
chains/base/contracts        B20GiftVault.sol and the first GiftVault.sol for Base, their Foundry tests, deploy scripts and deployment records
chains/base/core             Base server code in TypeScript: the new vault's adapter, quote, purchase calls, relayer and keeper, and the first vault's pricing, claim gate, notes and links
chains/base/security         the attack run against the live Base Sepolia vault, with every transaction
chains/base/docs/security    the first Base vault's threat model
chains/bnb/contracts         BStockGiftVault.sol and the first GiftVault.sol for BNB Chain, their Foundry tests (unit, fuzz, invariant, fork, attacks), deploy and verify scripts
chains/bnb/core              BNB Chain server code in TypeScript: the new vault's adapter, route quote and check, private send, relayer and keeper, the Binance API client, and the first vault's quote checks and claim relayer
chains/bnb/agent             moi, the sender agent for the Binance Agentic Wallet
chains/bnb/docs/security     system description, threat model and attack record for the first BNB Chain vault
chains/bnb/deployments       the new BNB Chain vault's deploy record, and the early BNB Chain claims, rebuilt once from the chain's history
chains/team-wallets.json     the published list of Moi's own wallets, left out of every count
packages/web                 Moi's first site, for BNB Chain only
ARCHITECTURE.md              what each part does and the exact reads and writes the site makes
```

Adding a chain means a new folder under `chains` with its own vault built on `GiftEscrow` and its own adapter for `chains/escrow/core`, and one line in each of the site's chain lists, such as the vault registry and the stock sources (`apps/web/src/lib/stockFeed.ts`).

## Tech stack

| Layer | What Moi uses |
|---|---|
| Chains | Base mainnet (8453) and Base Sepolia (84532) for practice, BNB Smart Chain mainnet (56) |
| Contracts | Solidity 0.8.30 on Base and 0.8.28 on BNB Chain, OpenZeppelin Contracts v5.7.0, Foundry with forge-std v1.17.0, and `base-std`, Base's Solidity library for its B20 token and Policy Registry precompiles |
| Server code | TypeScript 7.0.2, viem 2.57.20 (2.57.3 in the first BNB Chain site), zod 4.6.7 (4.6.5 for BNB Chain), jose 6.2.12, ox 1.8.18, Vitest 5.1.0 (5.0.3 for BNB Chain) |
| Site | Next.js 16.4.6, React 19.3.1, Tailwind CSS 4.3.5, Fumadocs 16.16.2 for `/docs`, Mermaid 12.1.0 for the diagrams, three.js 0.186.1 with React Three Fiber 9.8.1 and GSAP 3.15.0 for the hero |
| Sign-in | Privy (`@privy-io/react-auth` 3.52.0): email or Google, with an embedded wallet |
| Base services | Aero (formerly Aerodrome) for the swap, Chainlink price feeds, Coinbase's country stamp on the Ethereum Attestation Service, Coinbase's paymaster for passkey wallets, and Base Builder Codes |
| BNB Chain services | The Binance Web3 API (RWA Data, Trading, Transaction simulate), Uniswap's Permit2 for signed payments, 48 Club's privacy RPC for every purchase, NodeReal for old state and events, Chainlink on Base as the second price, and the Binance Agentic Wallet (`@binance/agentic-wallet` 1.10.0) |
| Shared store | Upstash Redis over REST (`@upstash/redis` 1.41.0, `@upstash/ratelimit` 2.2.1) |
| Hosting | Vercel, with two daily jobs in `apps/web/vercel.json`: Base at 03:00 UTC and BNB Chain at 03:10 UTC |
| Verification | Sourcify, exact match on all five vaults |

## Security

The new vaults' rules are numbered and cited in [their threat model](chains/vault-core/docs/security/threat-model.md): each rule names the code that keeps it, and the non-goals and the runbook for a stolen approver key are written out. The first vaults keep their own: [Base](chains/base/docs/security/threat-model.md) has rules C1 to C48 and accepted weaknesses N1 to N12, and [BNB Chain](chains/bnb/docs/security/threat-model.md) has rules C1 to C61 and N1 to N9. [The system description for BNB Chain](chains/bnb/docs/security/system-description.md) says what the first BNB system does before any protection is added.

- A gift pays out once, in full, to one address: the recipient named in a valid claim, or the stored sender on a return.
- A claim needs a signature by that gift's own key over this vault, this chain, this gift and this recipient. In the new vaults and the first Base vault it also needs an approval signed by Moi's approver that lasts no more than ten minutes, and in the new vaults that approval dies whenever the approver is stopped or changed. In the first BNB Chain vault only the relayer address the owner set may send it.
- A purchase in a new vault needs Moi's signed OK for exactly that payer, terms, amount, minimum, route and deadline. The vault measures what arrived and refuses less than the minimum, and its pay-in coin must end where it began.
- Nobody, the owner included, can move a gift. The vaults have no upgrade path, and `renounceOwnership()` always reverts.
- Taking a gift back never needs Moi. It works from the chain alone, even while the vault is paused or the approver is stopped.
- The vault asks the stock's own compliance rules whether the original sender is still allowed, and refuses to pay out if the token says no.
- The key never reaches Moi's server. Only signatures made with it do.
- A purchase the vault recorded without Moi's logged OK raises the purchase alarm, which stops every new approval on that vault until a person clears it.

The recorded attacks on the first vaults, all refused:

| Chain | Record | Result |
|---|---|---|
| Base | [319 transactions](chains/base/security/results/sepolia-attacks.md) from Moi's own test wallets against the live Base Sepolia vault, built 19 November 2026 | 153 mined and refused for the expected reason, 10 refused in simulation, 47 allowed by design and checked, none broke a rule |
| BNB Chain | [19 attacks](chains/bnb/docs/security/attacks/contract.txt) on a fork of the live vault, recorded 8 October 2026 and passing again in the test run above | 19 passed, 19 refused |
| BNB Chain | [32 attacks](chains/bnb/docs/security/attacks/server-2026-11-26.txt) on the server in process, run 26 November 2026 | 32 attacks, 32 refused |

The [record of each BNB Chain attack, rule by rule,](chains/bnb/docs/security/attacks/README.md) says which rules a script cannot attack. The earlier server run with the wrap attacks is [server.txt](chains/bnb/docs/security/attacks/server.txt). The new vaults' tests, fork runs and live simulations before their deploy are in section 6 of their threat model.

What is not covered. No attack scripts have been run against any vault on a main network. These are dated runs, not a claim that the code is audited. Moi does not defend against these: a stock issuer pausing a token or blocking an address (the vault included), Binance's trading contract beyond what the BNB Chain vault checks of its outcome, a VPN with a false declaration, one person with many email accounts on a drop, a link that reaches the wrong hands, a break-in at Moi's hosting, store or node provider, look-alike sites, the public record of who gave what to whom, and a fall in the stock's price. The [security page](https://moigift.site/docs/security) lists them all.

## Roadmap

Nothing here is built yet. The [roadmap page](https://moigift.site/docs/roadmap) has the full list, grouped with no dates.

Now:

- A Moi MCP server. MCP, the Model Context Protocol, is an open standard that lets an AI app use an outside tool. With it, an AI app will send gifts and drops on Base and BNB Chain, check them, read the proof count, take back gifts nobody has opened, and open gifts sent to you. It will work in ChatGPT, Claude, Codex, Cursor and any other app that supports MCP.
- The first wallets for AI agents: Coinbase Wallet MCP on Base, where you approve each gift in your Coinbase wallet, and the Binance Agentic Wallet on BNB Chain, which already makes gifts through the [sender agent](https://moigift.site/docs/sender-agent).
- Paying by debit or credit card, shown as "coming soon" on the send page today.

Next:

- More wallets for AI agents: MetaMask's agent wallet and Privy's agent wallets.
- More stocks on both chains.

Later:

- More chains where tokenized stocks live, with Moi still one product and no default chain.
- A vault for gifts that run past 30 June 2027, the new vaults' end date.

## Licence

MIT. See [LICENSE](LICENSE).

## Acknowledgments

Moi is built on Base, with Coinbase's tokenized stocks and the B20 token standard, Base's Policy Registry, Builder Codes and Base Account passkey wallet, and Coinbase's paymaster. It is also built on BNB Chain, with the bStocks issued by Binance's partner, the Binance Web3 API and the Binance Agentic Wallet. Thanks to Privy for the friend's wallet, Aerodrome (now Aero) for the swap, Chainlink for prices, 48 Club for the private send every BNB Chain purchase goes through, NodeReal for honest old state and events on BNB Chain, Uniswap's Permit2 for signed payments, Upstash and Vercel for the store and hosting, OpenZeppelin, Foundry, viem and Sourcify for the contracts and their proof, Next.js and Fumadocs for the site and its docs, and three.js, GSAP and Mermaid for what people see. b402 powered the five-cent wrap fee that Moi's first BNB Chain site once took, and no gift needs it now.
