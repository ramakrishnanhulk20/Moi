# Moi

Moi is the gift of money Tamil families give at weddings, written in the family's notebook so it is never forgotten. Here the gift is a real share of a company, sent as a link, and the notebook is a blockchain.

You send someone a real stock as a link. They open it with an email or a Google sign-in: no wallet app, no seed phrase, and no network fee, because Moi pays it.

Live today: [moi-gift.vercel.app](https://moi-gift.vercel.app)

## Chains

Moi is one product on more than one chain. No chain is the default: a gift's chain comes from the stock the sender picks, and every gift link names its chain.

| Chain | Stocks | Where it stands | Details |
|---|---|---|---|
| BNB Chain | bStocks | Live on mainnet since October 2026 | [chains/bnb](chains/bnb/README.md) |
| Base | Coinbase tokenized stocks | Vault live on Base Sepolia; not on mainnet yet | [chains/base](chains/base/README.md) |

## What is in this repo

- `chains/<chain>/`: everything one chain needs. Its vault contract, its server code, its security work and its own README with addresses and proof commands.
- `apps/web`: the site being rebuilt to serve every chain from one place. Today it holds the Base server routes; the screens are not built yet.
- `packages/web`: the BNB site exactly as it runs today.

Adding a chain means adding a folder under `chains` and one line to the app's chain list.

## Check it yourself

No keys are needed for the tests:

```sh
npm ci
npm test
```

That runs 1,655 TypeScript tests across both chains and the new app. The contract tests need [Foundry](https://getfoundry.sh), and each chain's README gives its commands.

## Licence

MIT. See [LICENSE](LICENSE).
