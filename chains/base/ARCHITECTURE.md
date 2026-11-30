# Moi architecture

This describes the first Base vault, which serves gifts made before 30 November 2026. New gifts: [chains/vault-core/ARCHITECTURE.md](../vault-core/ARCHITECTURE.md).

This is how Moi is put together, and the exact interface the web app is built against. The backend described here is built, tested and live on Base mainnet and Base Sepolia, and the web app in `apps/web` is built against it. The few items not built yet are marked "to be built" or "not built yet".

## 1. What Moi is

Moi lets you give a friend, or a whole community, a real share of a stock such as Nvidia with nothing more than a link. The sender buys a Coinbase tokenized stock with USDC and locks it in the GiftVault contract on Base; the receiver opens the link, signs in with an email code or Google, and gets the share in a new wallet with no seed phrase and no gas. The vault pays a gift only to a receiver named by both the link's key and our approval, or back to its sender, and nobody else, the owner included, can move it.

## 2. System overview

Who talks to whom, and what crosses each line. The claim key's private half never crosses any line: it stays in the sender's tab and in the link.

```mermaid
flowchart LR
  subgraph people["Browser"]
    sender["Sender on the send page<br/>makes the claim key"]
    swallet["Sender's own wallet"]
    receiver["Receiver on the claim page<br/>key in the link fragment"]
  end

  subgraph web["Next.js web app (apps/web)"]
    pages["Pages<br/>send, open, gift, sent, proof, docs"]
    routes["API routes<br/>send, wallet challenge, claim, decline"]
    cron["Daily keeper route<br/>calls runKeeper"]
  end

  core["chains/base/core<br/>server logic"]
  store[("Upstash Redis")]
  privy["Privy<br/>sign-in and the receiver's wallet"]
  relayer["Our relayer wallet"]

  subgraph market["Base mainnet market data"]
    feeds["Chainlink price feeds"]
    aero["Aero pools and router"]
    stamp["Coinbase country stamp"]
  end

  subgraph onbase["Base mainnet and Base Sepolia"]
    vault["GiftVault"]
    tokens["Stock tokens (B20)<br/>and Policy Registry"]
  end

  sender -->|"gift terms, claim key address, key proof, sealed note"| routes
  routes -->|"four calls to sign"| sender
  sender -->|"four calls"| swallet
  swallet -->|"USDC approve, swap"| aero
  swallet -->|"stock approve"| tokens
  swallet -->|"createGift"| vault
  receiver <-->|"email code or Google, identity token"| privy
  receiver -->|"claim signature, identity token, declaration hash"| routes
  routes -->|"approval, or the claim's hash"| receiver
  receiver -->|"wallet path: claim"| vault
  pages -->|"getGift, slotsLeft, events"| vault
  routes -->|"request body, platform headers, client address"| core
  cron -->|"once a day"| core
  core -->|"load Privy's public keys"| privy
  core <-->|"reservations, locks, nonce, rate limits, caches"| store
  core -->|"quote and bundle simulation"| aero
  core -->|"price and freshness"| feeds
  core -->|"recipient's stamp"| stamp
  core -->|"gift, pause, policies, reserve at one block"| vault
  core -->|"approved claim, decline, refund"| relayer
  relayer -->|"vault calls with the Builder Code"| vault
  vault -->|"transferWithMemo, policy checks"| tokens
```

## 3. Sending and claiming, end to end

Part 1 is a sender gifting a stock. Part 2 is the receiver claiming it. The notes show where each secret lives. The claim key's private half lives only in the sender's tab and then in the link; the server keys live only on the server.

```mermaid
sequenceDiagram
  autonumber
  participant S as Sender browser
  participant SW as Sender wallet
  participant API as Web app routes
  participant C as chains/base/core
  participant U as Upstash
  participant M as Aero, Chainlink, stamp
  participant V as GiftVault
  participant RL as Our relayer
  participant P as Privy sign-in
  participant R as Receiver browser

  rect rgba(120, 160, 255, 0.12)
  Note over S,R: Part 1. Sending a gift
  S->>S: make a fresh claim key in the tab
  Note right of S: the claim key's private half never leaves this tab
  S->>S: claim key signs KeyProof(sender), note sealed under the claim key
  S->>API: stock, usdcIn, slots, claim key address, key proof, terms, declaration hash
  API->>C: prepareGift(body, platform headers)
  C->>M: quote on the pinned Aero pool, Chainlink price, simulate all four calls
  M-->>C: amount out, price, simulated balances
  C-->>API: bundle of four calls, each with to, data and gas
  API-->>S: the four calls
  S->>SW: sign the four calls in order
  SW->>M: USDC approve, swap on Aero
  SW->>V: stock approve on the token, then createGift(params, keyProof)
  V-->>SW: GiftCreated(giftId, token, sender, claimKey, amountPerSlot, slots)
  S->>V: getGift(giftId) to read the gift back
  S->>S: show the link /g/base/giftId with the key in the fragment
  end

  rect rgba(120, 220, 160, 0.12)
  Note over S,R: Part 2. Claiming it
  R->>R: read the key from the fragment, wipe it from the address bar
  R->>V: getGift(giftId), the key's address must equal claimKey
  R->>P: sign in with an email code or Google
  Note left of R: across a Google redirect the key waits in sessionStorage only
  P-->>R: identity token and the wallet Privy made for them
  R->>R: tick the declaration, claim key signs Claim(giftId, recipient)
  R->>API: giftId, recipient, key signature, identity token, declaration hash, path
  API->>C: handleClaimRequest(body, platform headers, client address)
  C->>C: verify the identity token with Privy's public keys
  C->>U: rate limits, one slot per person
  C->>M: recipient's country stamp, gift value at its creation block
  C->>V: pause, gift, recipient, key signature, holder gate, token policies, reserve
  C->>C: approver key signs Approval(giftId, recipient, deadline)
  Note over C: approver, relayer and identity hashing keys and the Coinbase API key live only here
  C->>U: record the approval before it leaves
  alt relayer path
    C->>RL: claim(giftId, recipient, keySignature, deadline, approval)
    RL->>V: claim transaction with the Builder Code
    V-->>RL: GiftClaimed(giftId, recipient, submitter, amount)
    C-->>API: relayed, with hash, block and amount
    API-->>R: the claim's hash
  else wallet path
    C-->>API: approved, with approval and deadline
    API-->>R: approval and deadline
    R->>V: claim from the receiver's own wallet before the deadline
    V-->>R: GiftClaimed(giftId, recipient, submitter, amount)
  end
  R->>R: show claimed only from GiftClaimed in a mined block, then erase the key
  end
```

## 4. Module map of chains/base/core

One box per file in `chains/base/core/src`. A solid arrow is an import the code runs; a dotted arrow imports types only. An arrow into the abi box means the module imports one or more of the generated ABIs.

```mermaid
flowchart TB
  subgraph grp_send["send"]
    send["send"]
    quote["quote"]
  end
  subgraph grp_gate["gate"]
    gate["gate"]
    approver["approver"]
    identity["identity"]
    privy["privy"]
    walletProof["walletProof"]
    walletChallenge["walletChallenge"]
    country["country"]
    stamp["stamp"]
    declaration["declaration"]
    clientAddress["clientAddress"]
    ratelimit["ratelimit"]
    gateTokens["gateTokens"]
  end
  subgraph grp_relayer["relayer"]
    relayer["relayer"]
    decline["decline"]
    keeper["keeper"]
  end
  subgraph grp_value["value"]
    value["value"]
    valueCache["valueCache"]
    price["price"]
    aero["aero"]
    stocks["stocks"]
    tokenWatch["tokenWatch"]
  end
  subgraph grp_store["store"]
    store["store"]
  end
  subgraph grp_chain["chain"]
    chain["chain"]
    http["http"]
    env["env"]
    deployment["deployment"]
    b20["b20"]
    vault["vault"]
    eip712["eip712"]
    builderCode["builderCode"]
    boot["boot"]
    subgraph abis["abi"]
      abi_giftVault["giftVault"]
      abi_aero["aero"]
      abi_b20["b20"]
      abi_chainlink["chainlink"]
      abi_eas["eas"]
      abi_erc20["erc20"]
    end
  end
  subgraph grp_browser["browser only"]
    note["note"]
    link["link"]
  end

  aero --> abis
  aero --> b20
  aero -.-> chain
  aero --> stocks
  approver --> abis
  approver --> b20
  approver -.-> chain
  approver --> eip712
  approver --> gateTokens
  approver -.-> store
  approver --> tokenWatch
  approver --> vault
  b20 --> abis
  b20 -.-> chain
  boot --> abis
  boot --> aero
  boot --> chain
  boot --> deployment
  boot --> env
  boot --> gateTokens
  boot --> privy
  boot --> store
  chain --> http
  decline -.-> aero
  decline --> chain
  decline --> clientAddress
  decline --> eip712
  decline --> gate
  decline --> ratelimit
  decline --> relayer
  decline -.-> store
  decline --> value
  decline --> valueCache
  decline --> vault
  gate --> abis
  gate -.-> aero
  gate --> approver
  gate --> clientAddress
  gate --> country
  gate --> declaration
  gate --> eip712
  gate --> identity
  gate --> ratelimit
  gate --> relayer
  gate --> stamp
  gate --> store
  gate --> value
  gate --> valueCache
  gate --> vault
  gate --> walletProof
  gateTokens --> abis
  gateTokens --> aero
  gateTokens -.-> chain
  gateTokens --> deployment
  gateTokens --> stocks
  gateTokens -.-> vault
  identity -.-> env
  identity --> privy
  keeper --> abis
  keeper -.-> aero
  keeper --> chain
  keeper -.-> gate
  keeper --> relayer
  keeper --> store
  keeper --> value
  keeper --> valueCache
  keeper --> vault
  price --> abis
  price --> aero
  price --> stocks
  quote --> abis
  quote --> aero
  quote --> b20
  quote --> builderCode
  quote -.-> chain
  quote --> price
  quote --> stocks
  ratelimit -.-> store
  relayer --> abis
  relayer --> builderCode
  relayer --> chain
  relayer -.-> env
  relayer --> http
  relayer --> store
  send --> abis
  send --> aero
  send --> builderCode
  send --> clientAddress
  send --> country
  send --> declaration
  send --> eip712
  send --> gateTokens
  send --> price
  send --> quote
  send --> ratelimit
  send --> stocks
  send -.-> store
  send --> tokenWatch
  send --> value
  stamp --> abis
  stamp --> aero
  stamp --> country
  store --> abis
  store -.-> chain
  store -.-> env
  tokenWatch --> abis
  tokenWatch --> aero
  tokenWatch --> b20
  tokenWatch -.-> chain
  tokenWatch --> stocks
  tokenWatch -.-> store
  value --> abis
  value --> aero
  value --> gateTokens
  value --> price
  value --> stocks
  value -.-> vault
  valueCache --> aero
  valueCache --> chain
  valueCache --> store
  valueCache --> value
  valueCache -.-> vault
  vault --> abis
  vault --> b20
  vault -.-> chain
  walletChallenge --> country
  walletChallenge --> gate
  walletChallenge --> identity
  walletChallenge --> ratelimit
  walletChallenge --> walletProof
  walletProof -.-> identity
  walletProof -.-> store
```

The files a route calls are `send.ts`, `gate.ts`, `decline.ts`, `walletChallenge.ts`, `keeper.ts` and `boot.ts`. `note.ts` and `link.ts` import nothing from this folder: they run in the browser and depend only on viem. `deployment.ts` reads the Sepolia record in `chains/base/contracts/deployments`.

## 5. The interface for the web app

### 5.1 Deployed addresses

| Network | What | Address |
|---|---|---|
| Base Sepolia (84532) | GiftVault, source verified (Sourcify exact match) | [0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa](https://base-sepolia.blockscout.com/address/0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa) |
| Base Sepolia | MOISTc, the stand-in stock token gifts are made in | [0xb2000000000000000000003885BfE5E8e724848a](https://base-sepolia.blockscout.com/address/0xb2000000000000000000003885BfE5E8e724848a) |
| Base Sepolia | MOISTBc, the stand-in holder token for holders-only drops | [0xb2000000000000000000000Bc107232479fC4073](https://base-sepolia.blockscout.com/address/0xb2000000000000000000000Bc107232479fC4073) |
| Base mainnet (8453) | GiftVault, source verified (Sourcify exact match). Deployed 25 November 2026 at block 61,980,240 by `DeployVaultBase.s.sol`, which wrote `chains/base/contracts/deployments/base-mainnet-vault.json` | [0xf97e6c5e16233092a566a619c5e74F2303139C74](https://basescan.org/address/0xf97e6c5e16233092a566a619c5e74F2303139C74) |
| Base mainnet | The ten launch stocks, with their Aero pools and Chainlink feeds | `LAUNCH_STOCKS` in `chains/base/core/src/stocks.ts` |
| Base mainnet | Aero's router (pinned) and USDC | `AERO_SWAP_ROUTER` and `BASE_USDC` in `chains/base/core/src/aero.ts` |

Facts the app needs about the Sepolia vault: it was deployed at block 59,415,901, the first block any event scan starts from. No gift may expire after 1814399999 (30 June 2027, 23:59:59 UTC), read live as `serviceEnd()`. Its signing domain is name `Moi`, version `2`, the chain id and the vault address.

All of these come from `chains/base/contracts/deployments/base-sepolia-vault.json`. Server code reads it through `loadSepoliaDeployment()` in `chains/base/core/src/deployment.ts`. Browser code imports the same JSON file, because `deployment.ts` uses a Node module. Nobody types an address by hand.

The Base mainnet deploy. `DeployVaultBase.s.sol` deploys the same source with the ten launch stocks listed, read from `deployments/base-launch-stocks.json` (written from `LAUNCH_STOCKS` by `npm run gen:launch` in `chains/base/core`, and held to it by a test). It takes four different addresses, each with one job: the deployer, the approver, the relayer and the owner wallet. The deployer owns the vault only until the owner wallet calls `acceptOwnership()`, which the script's last transaction offers; a mistyped owner address is recoverable because the deployer can offer again until someone accepts. The script refuses any chain but 8453, a record that already names a vault, and a deployer too short for the fees. Its rehearsal is `test/fork/DeployVaultBase.t.sol`: the same script on a copy of Base mainnet, then the owner wallet accepting and a gift made and opened in each of the ten stocks. Server code reads the record through `loadMainnetDeployment()`, which returns null while it says `"deployed": false` and throws on a record that claims a deployment and lacks a field. The site's vault list reads the same file through `baseMainnetVault` in `apps/web/src/lib/vaults.ts`. At start-up the server checks that the mainnet vault's approver is its own mainnet approver key, that the vault's owner is no key it holds, that its relayer key is the relayer the deploy named, and that no key does two jobs on one network or across the two.

### 5.2 The ABI

The vault's ABI is `giftVaultAbi` in `chains/base/core/src/abi/giftVault.ts`. It is generated from the compiled contract by `npm run gen:abi` in `chains/base/core`, and `test/abi.test.ts` fails if the two ever differ. Import it; never copy it.

Four core files run in a browser as they are, because they need only viem and ox: `abi/giftVault.ts`, `eip712.ts`, `declaration.ts` and `builderCode.ts`.

Vault calls that change state:

| Function | Who sends it |
|---|---|
| `createGift((address token, uint256 amountPerSlot, uint32 slots, address claimKey, uint64 opensAt, uint64 expiry, address gateToken, uint256 gateMin, bytes sealedNote) p, bytes keyProof) returns (uint256 giftId)` | The sender's wallet, as the fourth call of the bundle |
| `claim(uint256 giftId, address recipient, bytes keySignature, uint64 approvalDeadline, bytes approval)` | Our relayer, or the receiver's own wallet on the wallet path |
| `decline(uint256 giftId, bytes keySignature)` | Our relayer, or any wallet holding the claim key's Decline signature. Personal gifts only |
| `close(uint256 giftId)` | The drop's sender only |
| `refund(uint256 giftId)` | Anyone, from expiry on. Our keeper does it daily |

Vault reads:

| Read | Returns |
|---|---|
| `getGift(uint256 giftId)` | `Gift { token, sender, claimKey, gateToken, amountPerSlot, gateMin, opensAt, expiry, slots, claimed, state, sealedNote }`. An id never created returns state 0 |
| `slotsLeft(uint256 giftId)` | `uint32`: slots minus claimed while open, otherwise 0 |
| `hasClaimed(uint256 giftId, address recipient)` | `bool` |
| `giftSharesPerSlot(uint256 giftId)` | `uint256`: the token's own `toUIAmount` of one slot, the share count to show |
| `senderAllowed(uint256 giftId)` | `bool`: whether the token still accepts the sender, the same check claim runs. Never reverts |
| `liabilities(address token)` | `uint256`: what open gifts owe in that token, in raw units |
| `listedTokens()`, `isListed(address)` | The tokens new gifts may use |
| `nextGiftId()`, `paused()`, `approver()`, `pendingApprover()`, `serviceEnd()` | Vault status |
| `keyProofDigest`, `claimDigest`, `declineDigest`, `approvalDigest` | The digests each signature covers |

`state` is `0 None, 1 Open, 2 Claimed, 3 Declined, 4 Closed, 5 Refunded` (`GiftState` in `chains/base/core/src/vault.ts`). Limits read as constants: `MAX_SLOTS` 500, `MIN_CLAIM_WINDOW` 3,600 seconds, `MAX_LIFETIME` 90 days, `MAX_APPROVAL_WINDOW` 600 seconds, `APPROVER_DELAY` 48 hours, `MAX_NOTE_BYTES` 512.

Vault events:

| Event | Emitted when |
|---|---|
| `GiftCreated(uint256 indexed giftId, address indexed token, address indexed sender, address claimKey, uint256 amountPerSlot, uint32 slots, uint64 opensAt, uint64 expiry, address gateToken, uint256 gateMin)` | A gift or drop is funded |
| `GiftClaimed(uint256 indexed giftId, address indexed recipient, address submitter, uint256 amount, uint32 claimedSoFar)` | One slot is paid |
| `GiftDeclined(uint256 indexed giftId, address indexed sender, uint256 amount)` | A personal gift goes back to its sender |
| `DropClosed(uint256 indexed giftId, address indexed sender, uint256 amount, uint32 unclaimedSlots)` | A drop's sender takes back its unclaimed slots |
| `GiftRefunded(uint256 indexed giftId, address indexed sender, uint256 amount, uint32 unclaimedSlots)` | An expired gift goes back to its sender |
| `TokenListed`, `ApproverScheduled`, `ApproverChangeCancelled`, `SurplusRescued`, `Paused`, `Unpaused` | Owner actions, for the proof page |

Signatures. The four signed messages are `KeyProof(address sender)`, `Claim(uint256 giftId, address recipient)`, `Decline(uint256 giftId)` and `Approval(uint256 giftId, address recipient, uint64 deadline)`, under the domain above. Use `moiTypes` and `moiDomain(chainId, vault)` from `chains/base/core/src/eip712.ts`. The claim key signs the first three, in the browser. The approver signs the fourth, on the server.

### 5.3 Server functions

Each API route calls one function in `chains/base/core/src`. Bodies are JSON and every schema is strict, so an extra field is `bad_request`. Every bigint crosses JSON as a decimal string. Each function writes one log line per request through its `log` dependency; that line stays in the server log.

| Function | Route | Input | Output |
|---|---|---|---|
| `prepareGift(deps: SendDeps, body, { headers, clientIp })` in `send.ts` | send | the send body below; `headers` is the request's own `Headers` and `clientIp` the address the platform saw. After its local checks and before any chain or store read, the request is counted on that address's send ceiling, 12 a minute, and on the block around it | `{ kind: 'bundle', blockNumber, deadline, amountOut, minOut, amountPerSlot, slots, total, valueUsd8: { total, perSlot }, calls: [usdcApprove, swap, stockApprove, createGift] }`, each call `{ to, data, gas }`, or `{ kind: 'refuse', code }` |
| `handleWalletChallengeRequest(deps: WalletChallengeDeps, body, { headers, clientIp })` in `walletChallenge.ts` | wallet challenge | `{ chainId: 84532 or 8453, giftId, wallet, identityToken }`: the outside wallet the signed-in person wants to be paid to. The same country, sign-in and rate-limit checks as a claim, in the same order; chain time comes from the latest block | `{ kind: 'challenge', typedData }`, where `typedData` is `{ domain: { name: 'Moi wallet proof', version: '1', chainId, verifyingContract: vault }, types, primaryType: 'WalletProof', message: { giftId, wallet, nonce, expiresAt } }` for the outside wallet to sign, good once for 300 seconds, or `{ kind: 'refused', code }` |
| `handleClaimRequest(deps: GateDeps, body, { headers, clientIp })` in `gate.ts` | claim | the claim body below; `clientIp` from Vercel's `ipAddress(request)` | `{ kind: 'relayed', hash, blockNumber, amount }` on the relayer path, `{ kind: 'approved', approval, deadline }` on the wallet path, or `{ kind: 'refused', code }` |
| `checkWalletProof(deps, request, chainNow)` in `walletProof.ts` | none: `handleClaimRequest` calls it when the body carries `walletProof` | `{ chainId, vault, giftId, wallet, identityHash, nonce, expiresAt, signature }` | `'ok'`, `'expired'`, `'unknown_or_used'`, `'wrong_identity'`, `'bad_signature'` or `'store_unavailable'`. Anything but `'ok'` reaches the caller as `recipient_not_own` or `store_unavailable` |
| `handleDeclineRequest(deps: DeclineDeps, body, { clientIp })` in `decline.ts` | decline | `{ chainId: 84532 or 8453, giftId, keySignature }`, the key signature over `Decline(giftId)`. No country, declaration or sign-in, because a decline only returns tokens to the sender | `{ kind: 'relayed', hash }` or `{ kind: 'refused', code }` |
| `runKeeper(deps: KeeperDeps, { chainId, maxRefunds? })` in `keeper.ts` | daily keeper, called only by the platform's schedule | `maxRefunds` 0 to 1,000, default 50 | `{ ran: true, nonce, scanned, valuations, refunded: [{ giftId, hash }], skipped: [{ giftId, reason }], cursorBefore, cursorAfter, stopped? }` or `{ ran: false, reason: 'busy' or 'store_unavailable' }`. Throws on a network it does not serve |
| `bootCheck(env, connectors?)` in `boot.ts` | server start, before the first request | `process.env` | `{ ok: true }`, or `{ ok: false, problems }`, which stops the server. Problems name settings and addresses only and go to the log |

The send body (Base mainnet only):

| Field | Form |
|---|---|
| `chainId` | the number 8453 |
| `stock` | address of a launch stock token |
| `usdcIn` | USDC base units (6 decimals) as decimal digits, 1 to 10 digits, no leading zero |
| `buyer` | the sender's address, which signs all four calls |
| `slots` | a whole number, 1 for a personal gift, up to 500 for a drop |
| `claimKey` | the claim key's address, never zero |
| `keyProof` | 65-byte hex: the claim key's signature over `KeyProof(buyer)` |
| `opensAt`, `expiry` | Unix seconds as decimal digits; `opensAt` "0" opens at once |
| `gateToken`, `gateMin` | a token on our list and a raw minimum, or the zero address and "0" for no gate |
| `sealedNote` | hex, at most 512 bytes; "0x" for none |
| `declarationHash` | `DECLARATION_V1_HASH` |

The claim body:

| Field | Form |
|---|---|
| `chainId` | the number 84532 or 8453 |
| `giftId` | decimal digits, no leading zero |
| `recipient` | the receiver's sign-in wallet, or an outside wallet proven by `walletProof` |
| `keySignature` | 65-byte hex: the claim key's signature over `Claim(giftId, recipient)` |
| `identityToken` | the Privy identity token of the signed-in person, at most 4,096 characters and no more than an hour old |
| `declarationHash` | `DECLARATION_V1_HASH` |
| `path` | `'relayer'` (we send the claim) or `'wallet'` (the receiver's wallet sends it) |
| `walletProof` | optional `{ nonce, expiresAt, signature }`: the outside wallet's signature over the `typedData` from the wallet challenge route, with that message's `nonce` and its `expiresAt` as decimal digits |

How the dependencies are built, once per server process: `makeStore(loadStoreEnv())` in `store.ts`; `makeLimiters(store, new Map())` in `ratelimit.ts`, with the Map made outside any handler; `makePrivyVerifier(loadIdentityEnv())` in `identity.ts`; `makePublicClient('base-sepolia' or 'base', rpcUrl)` in `chain.ts`; `makeRelayerWalletClient(...)` and `relayerLimits(loadEnv())` in `relayer.ts`; the approver account from viem's `privateKeyToAccount`; the vault and deploy block from `loadSepoliaDeployment()`. Base mainnet is served from the moment `loadMainnetDeployment()` returns a vault instead of null: the server then loads `loadMainnetChainEnv()` (its own approver and relayer keys and limits), builds a second network the same way, hands the vault to `prepareGift`, and the keeper visits both chains. The deploy record decides this, not a setting. One network is `{ vault, deployBlock, client, approverAccount, relayer: { client, walletClient, store, limits, log } }` (`GateNetwork` in `gate.ts`). The settings are named in `.env.example`.

### 5.4 Refusal codes

Every code is lowercase words joined by `_`, with at most one `:` before a sub-code (`isPublicCode` in `gate.ts`). These are the only reasons a caller ever sees.

| Function | Public refusal codes |
|---|---|
| `prepareGift` | `bad_request`, `blocked_place`, `declaration_required`, `gate_token_not_listed`, `bad_key_proof`, `rate_limited`, `token_under_review`, `pricing_hold`, `store_unavailable`, `quote_refused:<quote code>`, `price_unavailable`, `pool_unfair`, `bad_amount`, `too_close_to_cap`, `simulation_failed`, `upstream_error`, `vault_not_deployed` |
| `handleClaimRequest` | `bad_request`, `blocked_place`, `declaration_required`, `rate_limited`, `store_unavailable`, `sign_in_required`, `linked_account_unsupported`, `recipient_not_own`, `bad_key_signature`, `over_cap`, `price_unavailable`, `gas_not_sponsored`, `slot_taken`, `gift_full`, `approval_pending`, `cooling_down`, `lapsed_too_often`, `chain_refused:<chain code>`, `relayer_busy`, `relay_failed:<relay code>` |
| `handleDeclineRequest` | `bad_request`, `rate_limited`, `store_unavailable`, `gift_not_open`, `not_a_personal_gift`, `bad_key_signature`, `gas_not_sponsored`, `chain_unavailable`, `relayer_busy`, `relay_failed:<relay code>` |
| `handleWalletChallengeRequest` | `bad_request`, `blocked_place`, `rate_limited`, `store_unavailable`, `sign_in_required`, `linked_account_unsupported`, `proof_not_needed`, `chain_unavailable` |
| `runKeeper` (log only) | skip reasons `below_floor`, `not_a_launch_stock`, `price_refused`, `price_unavailable`, `valuation_failed`, `valuation_cap`, `max_refunds`, `store_unavailable`, `relayer_busy`, `keeper_lock_lost`, `relay_failed:<relay code>`; stop reasons `rpc_unavailable`, `store_unavailable`, `keeper_lock_lost` |

| Sub-code | Values |
|---|---|
| quote code | `stock_unverified`, `bad_amount`, `impact_too_high`, `partial_fill`, `zero_recipient`, `recipient_not_buyer`, `token_refuses`, `multiplier_change`, `simulation_failed`, `upstream_error` |
| chain code | `wrong_chain`, `vault_paused`, `bad_recipient`, `gift_not_open`, `not_open_yet`, `too_close_to_expiry`, `already_claimed`, `bad_key_signature`, `gate_token_not_listed`, `not_a_holder`, `token_refuses`, `reserve_short`, `token_under_review`, `approver_mismatch`, `store_unavailable`, `upstream_error` |
| relay code | `lock_lost`, `relayer_unsettled`, `store_unavailable`, `rpc_unavailable`, `simulation_failed`, `gas_price_ceiling`, `daily_cap`, `reverted`, `no_event`, `timeout` |

The note functions run in the browser and call no route. `sealNote` and `publicNote` answer `{ ok: true, note }` or `{ ok: false, reason: 'too_long' or 'bad_characters' }`; a sealed note holds up to 481 bytes of UTF-8 text and a public one 511. `openNote` answers `none`, `text`, `locked` (sealed, and no key given) or `unreadable`.

Three codes to know. `prepareGift` answers `vault_not_deployed` when there is no Base mainnet deploy record, after running every other check. The first mainnet vault has been deployed since 25 November 2026, so it no longer does. `handleClaimRequest` answers `price_unavailable` for a gift id that does not exist. `gas_not_sponsored` means we do not pay gas for this gift: its slot was worth less than $0.50 when it was created, or, for a decline, it cannot be priced. The person's own wallet can still send the call.

### 5.5 Reads the app makes from the chain

The app reads these directly over the network's RPC, with `giftVaultAbi`:

- Gift and claim pages: `getGift(giftId)` for the status, times, slots and sealed note; `slotsLeft(giftId)` for a drop; `hasClaimed(giftId, recipient)`; `giftSharesPerSlot(giftId)` for the share count; `senderAllowed(giftId)` to warn when the token has since blocked the sender.
- The claim page checks that the address of the key in the link equals `getGift(giftId).claimKey` before it signs anything.
- The send page reads `getGift(giftId)` back after `GiftCreated` and only then shows the link.
- Proof page: the five gift events from the deploy block on, with the recipients of `GiftClaimed` as the proof number, minus the published team wallets. Relayer transactions never count as users. The page says when a scan is incomplete. Reserves are the token's `balanceOf(vault)` against `liabilities(token)`.

### 5.6 Writes the user's own wallet makes

- Send: the four calls from `prepareGift`, in order and exactly as handed over, `to`, `data` and `gas` unchanged: USDC approve to Aero's router, the swap, the stock approval to the vault for exactly `total`, then `createGift`. A smart wallet sends all four as one atomic batch. A plain wallet sends four transactions; see the rule on re-running `prepareGift` below. Since 30 November 2026 the send page makes new gifts in the new vault, and sends these calls only to finish a gift a browser started in this one.
- Wallet-path claim: `claim(giftId, recipient, keySignature, deadline, approval)` from the receiver's own wallet, with the `approval` and `deadline` that `handleClaimRequest` returned, sent at once. An approval lives 300 seconds. One left to lapse costs that person a 15-minute wait on that gift, and a second lapse ends their approvals on it. No gas sponsor pays for this path, because C26 was dropped on 23 November 2026, so this wallet pays its own gas.
- Self-sent decline: `decline(giftId, keySignature)` from any wallet, with the claim key's signature over `Decline(giftId)`. This is the way out when the decline route answers `gas_not_sponsored`. It works while the vault is paused.
- Close and refund: `close(giftId)` from the drop's sender; `refund(giftId)` from anyone once the gift has expired.
- Every call the app builds itself ends with Moi's Builder Code: `withBuilderCode(data)` from `chains/base/core/src/builderCode.ts`. The calls from `prepareGift` already carry it.

### 5.7 Rules the app must keep

1. The claim key stays in the tab. The browser makes it, and its private half lives only in the link fragment. A link names its chain: `/g/base/{giftId}#{key}` on Base mainnet and `/g/base-sepolia/{giftId}#{key}` on Base Sepolia, from the list `LINK_CHAINS`, so no chain is the default and a new chain adds one line. `chains/base/core/src/link.ts` is the only code that builds or reads a gift link (`giftLink`, `parseGiftPath`, `parseClaimKeyFragment`); the key is 43 base64url characters, and a fragment in any other spelling is refused. A path with no chain word, `/g/{giftId}`, is the form of Moi's first links on BNB Chain: it is never written again and `parseFirstLinkPath` reads it only so those gifts can still be opened. The claim page reads it once, removes it from the address bar and keeps it in memory. It is held in `sessionStorage` only across a Google sign-in redirect, and erased after the claim. No request, log, analytics event, error report or session replay ever carries it: only the signatures it makes leave the tab. Claim pages run under a content security policy, cannot be framed, send no referrer and never redirect to another origin.
2. Platform headers only. `platformMeta` in `apps/web/src/server/platform.ts` is the one place that reads them (5.8); a route passes its answer to the function untouched. The country comes only from `x-vercel-ip-country` and `x-vercel-ip-country-region`, and the client address only from Vercel's `ipAddress(request)`. Never read `X-Forwarded-For`, `cf-ipcountry` or a country in the body. Off Vercel a caller can set these headers, so only the Vercel deployment proves the region gate.
3. The declaration. Show `DECLARATION_V1` from `chains/base/core/src/declaration.ts` word for word, and send `DECLARATION_V1_HASH` (`0x9a1834989d2c6e8eb215541210e47d4ae0157f99ea258d66b34127f8208192fa`) only once the person has ticked it. Import both; never retype them.
4. Re-run `prepareGift` before `createGift` on a plain wallet. A plain wallet sends the four calls as four transactions, and the swap's 300-second deadline does not bind `createGift`. Right after the swap lands, call the send route again with the same body, and send the stock approval and `createGift` from that fresh answer only. Any refusal stops the send; the bought stock stays in the sender's wallet. A smart wallet sends one atomic batch and needs no second run.
5. Never show raw upstream text. Show the fixed codes from 5.4, mapped to the app's own words. For a transaction the user's wallet sends, decode the vault's custom error with `giftVaultAbi` and show the app's words for it, never the RPC or wallet message.
6. "Claimed" comes only from `GiftClaimed` in a mined block, never from a transaction status or a bundler reply.
7. Text written by senders, and token names, shows as plain text, length-capped and labelled as theirs, with links not clickable, and never in page titles or link previews. Notes go through `chains/base/core/src/note.ts`, in the browser only: `sealNote(text, claimKey, { chainId, vault })` for a personal gift, `publicNote(text)` for a drop (the send page says a drop's note is public), and `openNote(note, { chainId, vault }, claimKey?)` to read one. Show only the text `openNote` returns; it has already removed control characters and direction overrides.
8. Before anyone accepts, the gift and drop pages say that the vault holds the tokens, that the sender can take them back until claimed, when the gift expires, and that the refund reaches the sender by itself.
9. Send a fresh identity token. Read it from Privy right before each claim or wallet-challenge request (`getIdentityToken`). The server refuses a token issued more than an hour ago, and one issued before the person's wallet existed lists no wallet. Both answer `sign_in_required`: call Privy's `refreshUser` once, then send the request again with the new token. Identity tokens must be switched on in the Privy app's settings, or the browser has none to send.

### 5.8 The website's routes

`apps/web` is the Next.js app. Each route file is a few lines: it reads the body, takes what the platform says about the caller, and calls one function from 5.3. Every route here carries its chain in the path, `/api/base/...`, and serves both Base networks; the network itself is the `chainId` in the request. Paths with no chain in them, such as `/api/claim`, are left free: they are the paths of Moi's first server, on BNB Chain, and links and tools already out in the world still call them.

| Route | Method | Calls | Notes |
|---|---|---|---|
| `/api/base/send` | POST | `prepareGift` | Base mainnet only. Since 30 November 2026 the send page calls it only to finish a gift a browser started in this vault |
| `/api/base/claim` | POST | `handleClaimRequest` | a relayed claim waits for its receipt, up to two minutes. A body with a `vault` field goes to the new vault's gate instead |
| `/api/base/wallet-challenge` | POST | `handleWalletChallengeRequest` | a body with a `vault` field goes to the new vault instead |
| `/api/base/decline` | POST | `handleDeclineRequest` | a body with a `vault` field goes to the new vault instead |
| `/api/base/keeper` | GET | `runKeeper`, once per served network, then the new vault's refund keeper and its purchase alarm | only with `Authorization: Bearer <CRON_SECRET>`; Vercel's daily schedule in `apps/web/vercel.json` sends it, everyone else gets 401 before anything is built |
| `/api/base/stocks` | GET | `listStocks` in `chains/base/core/src/stockList.ts`, through `cachedStocks` in `apps/web/src/server/stocks.ts` | The ten launch stocks with their feed prices. One read is shared for 30 seconds, and it needs only `BASE_MAINNET_RPC` |
| `/api/base/paymaster` | POST, GET | `answerPaymaster` and `answerSponsorStatus` in `apps/web/src/server/paymaster.ts` | Passes a Moi gift's sponsorship request to Coinbase's paymaster (rule C48), and tells the send page whether Moi will pay a passkey wallet's fee |

Two more routes span every chain Moi serves and so carry no chain word: `/api/proof` and `/api/proof/details`. They are described in `ARCHITECTURE.md` at the repository root.

What the routes share, in `apps/web/src/server`:

- `http.ts`. A body must be declared `application/json` (415 otherwise), is read up to 16,384 bytes (413 past that, by its declared length or as it streams in) and must be valid UTF-8 JSON (400). A refusal always goes out as `{ "kind": "refused", "code": "<a code from 5.4>" }`, whichever word the function used, and anything else as the function's own result with every bigint as a decimal string. No reply is cached. The HTTP status only mirrors the code: 400 `bad_request`; 401 `sign_in_required`; 403 `blocked_place`, `declaration_required`, `linked_account_unsupported`; 429 `rate_limited`, `cooling_down`; 502 `relay_failed:*`; 503 `store_unavailable`, `chain_unavailable`, `upstream_error`, `relayer_busy`, `vault_not_deployed`; 500 `server_error`; 409 for every other code. The app reads the code, never the status.
- `platform.ts`. `platformMeta(request)` is the only place that reads what the platform says about a caller. On Vercel it passes the request's headers on untouched, with Vercel's `ipAddress(request)`. Anywhere else a caller could have written those headers, so it removes them and gives no address, and every gated route refuses. In local development only, `MOI_DEV_COUNTRY` (two capital letters, for example `IN`) stands in for the country.
- `deps.ts`. `serverDeps()` builds the dependencies of 5.3 once per server instance, after `bootCheck` has passed. When the check fails the request answers `server_error`, the reasons go to the log, and the next request tries again.
- `route.ts`. `postRoute` is the frame the four POST routes share.

Settings come from the repository's root `.env` on a developer's machine (read in `next.config.ts`) and from the Vercel project's environment in production. `CRON_SECRET` lives only in Vercel.

To prove the routes against a running server: `npm run prove:routes -- <base url> <dev|prod>`. It calls every route over HTTP and checks each answer; the top of `apps/web/scripts/prove-routes.ts` says what each mode needs and what it does not cover.

## 6. Where each rule lives in code

The rules are section C of [docs/security/threat-model.md](docs/security/threat-model.md). Contract functions are in `chains/base/contracts/src/GiftVault.sol`; every other file is in `chains/base/core/src`.

| Rule | Where it is upheld |
|---|---|
| C1 conservation | GiftVault `liabilities`, the payout math in `claim`, `decline`, `close`, `refund`; `rescueSurplus` |
| C2 one payout per recipient | GiftVault `_checkClaim` (`AlreadyClaimed`) and the `_claimed` record in `claim` |
| C3 final is final | GiftVault state checks in `_checkClaim`, `decline`, `close`, `refund`; `_record` before the pull; `_pay` |
| C4 exact pull | GiftVault `createGift` balance check (`AmountMismatch`) |
| C5 no hostage | GiftVault `decline`, `close`, `refund` (not pausable, never read the list); `renounceOwnership`; `Ownable2Step` |
| C6 approver delay | GiftVault `scheduleApprover`, `approver`, `cancelApproverChange` |
| C7 creation bounds | GiftVault `_checkCreate` |
| C8 not frozen at birth | GiftVault `_checkCreate`, `_transfersOpen`, `_authorized` |
| C9 payout targets | GiftVault `_checkClaim`, `_isLiveB20`; approver.ts `decideApproval` |
| C10 sender still allowed | GiftVault `_checkClaim`, `senderAllowed`, `_authorized` |
| C11 roles | GiftVault `close`, `decline`, the `onlyOwner` functions, zero checks in the constructor and `scheduleApprover` |
| C12 hostile gate token | GiftVault `_holdsGate`, `_readWord`; gateTokens.ts `isGateToken`, `gateDecision`; send.ts `prepareGift` |
| C13 listing | GiftVault `_setTokenListed`, `_isAssetB20` |
| C14 events and memo | GiftVault events and `_pay` |
| C15 one signature, one use | GiftVault typehashes and digest views; eip712.ts `moiTypes`; the shared vectors in `chains/base/core/test/vectors` |
| C16 strict recovery | GiftVault `_signedBy`; eip712.ts `recoverStrict` |
| C17 short-lived approvals | GiftVault `_checkClaim`, `approver`; approver.ts `APPROVAL_LIFETIME_SECONDS` |
| C18 key proof binds the sender | GiftVault `createGift`; send.ts `prepareGift` |
| C19 every check before approval | gate.ts `handleClaimRequest`; approver.ts `decideApproval`; identity.ts `checkSignIn`; privy.ts `verifyPrivyIdentityToken`; walletChallenge.ts `handleWalletChallengeRequest`; walletProof.ts `checkWalletProof`, `recipientIsOwn` |
| C20 one person, one slot | gate.ts `handleClaimRequest`; store.ts `reserveSlot`, `recordApproval`, `releaseSlot`, `noteLapses`, `readLapses`, `dropReservation`; identity.ts `emailHash` |
| C21 the token's own rules, live | approver.ts `decideApproval`; b20.ts `tokenAllows` |
| C22 places and declaration | country.ts `readPlatformCountry`, `countryDecision`; declaration.ts; the first checks of gate.ts and send.ts |
| C23 country stamp | stamp.ts `readCountryStamp`, `stampDecision` |
| C24 value rules | value.ts `giftValue`, `capsDecision`; price.ts `judgeGiftPrice`, `readCreationPrice`; valueCache.ts `cachedGiftValue`; send.ts `judgeAtCreation`, `fitsWithHeadroom` |
| C25 what an approval records | store.ts `recordApproval`, called from gate.ts |
| C26 sponsored gas | Dropped on 23 November 2026 with the move to one sign-in. Our relayer pays for every claim and decline (C27), so no claim or decline is gas-sponsored. Sender gifts from a Base passkey wallet are sponsored under C48 |
| C27 relayer | relayer.ts `withRelayerLock`, `relayVaultCall`, `settleRelayerNonce`; gate.ts records before relaying |
| C28 claimed from the event | relayer.ts `relayVaultCall`; gate.ts `markClaimed`; the claim page (rule 6 above) |
| C29 rate limits | ratelimit.ts `checkLimits`, `LIMITS`; clientAddress.ts `clientAddressKeys`; the limit steps of gate.ts, decline.ts, walletChallenge.ts and send.ts |
| C30 keeper | keeper.ts `runKeeper`; relayer.ts `dayCapFor` |
| C31 the swap handed out | aero.ts pinned router, `verifyStock`, `failedPoolChecks`; quote.ts `quoteBuy`; send.ts `prepareGift`, `bundleGift` |
| C32 upstream answers | stocks.ts `stockByToken`; chain.ts `assertChainId`; http.ts `boundedFetch` |
| C33 proof page counts | `apps/web/src/server/proofCount.ts` `readProofCount`, `readProofDetails`; the proof page in `apps/web/src/components/proof` |
| C34 break page | The break page, `apps/web/src/components/break` and `apps/web/src/lib/breakSim.ts`. Since 30 November 2026 it attacks a real open gift in each new vault rather than this one |
| C35 to C37 and C39 the web app | `apps/web`, held to rules 1, 6, 7 and 8 above. C35: `src/proxy.ts`, `src/lib/giftPagePolicy.ts`, the headers in `next.config.ts`, `src/lib/claimKeyStore.ts`. C36: `tokenLabel` in `src/lib/giftView.ts`. C37: `bundleFault` in `src/lib/sendCheck.ts` and `runSend` in `src/lib/sendRun.ts`. C39: the terms paragraph in `src/components/claim/GiftPage.tsx` |
| C38 sealed note | note.ts `sealNote`, `openNote`, `publicNote`, `cleanNoteText`: HKDF-SHA256 from the claim key, bound to the chain, vault and claim key address, then AES-256-GCM |
| C40 figures | GiftVault `giftSharesPerSlot`; the app's formatters `sharesText` in `apps/web/src/lib/giftView.ts` and `sharesForUsdc` in `apps/web/src/lib/giftFigures.ts` |
| C41 one parser per value | gate.ts `parseClaimRequest`; send.ts `parseRequest`; the request schemas in decline.ts and walletChallenge.ts; walletProof.ts parsers |
| C42 separate keys | boot.ts `bootCheck`; env.ts loaders |
| C43 Builder Code | builderCode.ts `withBuilderCode`; relayer.ts `makeRelayerWalletClient`; send.ts `giftCallData` |
| C44 monitor | Not built for this vault: the relayer float, sponsor spend, approver, store, RPC and domain are not watched yet. The new vault has a daily purchase alarm, `apps/web/src/server/escrow/purchaseAlarm.ts`, that catches purchases signed by a stolen approver key |
| C45 after a Base upgrade | The live proofs, `npm run prove:*` in `chains/base/core` |
| C46 token watch | tokenWatch.ts `checkToken`, `recordReview`; approver.ts `decideApproval`; send.ts `prepareGift` |
| C47 sign-in domains | Privy app settings: at launch the app allows the production domain only; localhost is listed during the build and removed before going live |
