# Moi

Moi is the Tamil word for the wedding gift that is written into the family notebook so it is never forgotten. This Moi writes the gift into Base: you send a real share of a stock as a link, and your friend opens it with nothing but an email.

Built for Base's Stocks Maxxing Season, on Coinbase tokenized stocks.

## What it does

- A sender buys a Coinbase tokenized stock with USDC and locks it in a vault behind a link. One link for one friend, or one link for a community of up to 500 people, one share each.
- The receiver needs no wallet, no seed phrase and no gas. They sign in with an email or Google, and Moi pays the gas for the claim.
- One gift per person, not per wallet. A visitor from a blocked country is refused before anything moves, and the stock token's own block list is always honoured.
- A note travels with the gift, sealed so that only someone holding the link can read it.
- If nobody claims a gift, the stock returns to the sender by itself when the gift expires. A receiver can also decline, which returns it at once.

## Where it stands (23 November 2026)

| Part | State |
|---|---|
| Gift vault, `chains/base/contracts` | Live on Base Sepolia, immutable, source verified on Sourcify |
| Server, `chains/base/core` | Built, and proven against Base Sepolia and Base mainnet reads |
| Website, `apps/web` | The API routes answer; the pages are not built yet |
| Base mainnet | Not deployed yet |

## Addresses on Base Sepolia

| Contract | Address |
|---|---|
| GiftVault | [`0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa`](https://sepolia.basescan.org/address/0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa) |
| MOISTc, a stand-in stock token | [`0xb2000000000000000000003885BfE5E8e724848a`](https://sepolia.basescan.org/address/0xb2000000000000000000003885BfE5E8e724848a) |
| MOISTBc, a second stand-in | [`0xb2000000000000000000000Bc107232479fC4073`](https://sepolia.basescan.org/address/0xb2000000000000000000000Bc107232479fC4073) |

The two stand-ins were made through Base's own B20 token factory and play the part of the stocks on the test network.

## Check it yourself

No keys are needed for the tests:

```sh
npm ci
npm test
```

That runs 1,127 TypeScript tests. The contract tests need [Foundry](https://getfoundry.sh):

```sh
sh chains/base/contracts/install-deps.sh
cd chains/base/contracts
FOUNDRY_PROFILE=unit forge test --match-path "test/unit/*"
```

We also attacked our own vault on the live test network: 319 transactions, and none broke a rule. Every one is listed, with its transaction hash, in [chains/base/security/results/sepolia-attacks.md](chains/base/security/results/sepolia-attacks.md).

The live proofs (`npm run prove:sepolia`, `prove:gate`, `prove:send`, `prove:routes` and the rest) call real networks and services, so they need the settings named in [.env.example](../../.env.example).

## How it is built

- [ARCHITECTURE.md](ARCHITECTURE.md): the whole system, with diagrams, and where each rule lives in code.
- [docs/security/threat-model.md](docs/security/threat-model.md): what can go wrong, and the 47 rules the build is held to.

## Licence

MIT. See [LICENSE](../../LICENSE).
