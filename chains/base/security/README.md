# Security self-audit: attacks on the live GiftVault

Run every attack against the Base Sepolia deployment and rebuild the results table, from the project root:

    sh chains/base/security/run-sepolia-attacks.sh

It needs Foundry (`forge`, `cast`, and `base-forge` for Denim token rules) and `curl`. Results:
`chains/base/security/results/sepolia-attacks.md` (the table), `chains/base/security/results/sepolia-attacks.log` (full output) and
`chains/base/security/deployments.json` (every contract the audit deployed, with its creation transaction, and the 48 hour clocks).
`sh chains/base/security/run-sepolia-attacks.sh table` sends nothing and only rebuilds the table, then prints the main vault's
state read live. `DRY=1` simulates the first stage of every live phase and sends nothing.

The script never reads `.env` and never sees a key: forge signs every transaction inside `src/RolePlan.s.sol`,
which reads each key by name and checks it against its live role before it plans anything. It refuses any chain but
84532, and any target that is not the vault, a stand-in token, a contract in `chains/base/security/deployments.json`, Base's
Policy Registry or B20 factory (only for lists and a token the deployer key administers), or a wallet the plan
derived for that run. Every attack that should be refused is simulated first and is sent only if the simulation is
refused too, so a real hole is reported, not exploited.

## Keys

| key in `.env` | role | sends transactions |
|---|---|---|
| `SECURITY_TESTNET_KEY` / `_ADDRESS` | the attacker: every attack comes from it, or from a wallet derived from it for one run and funded by it | yes |
| `SEPOLIA_DEPLOYER_KEY` / `_ADDRESS` | the main vault's owner, the stand-in tokens' issuer and admin, and the deployer of everything the audit adds | yes |
| `SEPOLIA_APPROVER_KEY` / `_ADDRESS` | the main vault's approver: signs approvals as the server would | no |
| `SEPOLIA_APPROVER_NEXT_KEY` / `_ADDRESS` | the approver the rotation vault moves to: signs approvals after the switch | no, needs no ETH |

## Phases

The old phases read only `SECURITY_TESTNET_KEY`. Every phase from `delay-start` on reads all four keys and checks each
one's role first; the last column says which ones it actually signs with.

| phase | attacks | signs with |
|---|---|---|
| `fork` | every attack, on a local copy of Base Sepolia (`src/ForkAttacks.t.sol`); nothing is sent | no key |
| `create`, `signatures`, `roles`, `state`, `extras`, `expiry` | the attacks the security wallet can send alone | security wallet |
| `delay-start` | deploys the ERC-1271 helper, the rotation vault and the contract-approver vault, verifies both vaults on Sourcify, and starts the two 48 hour approver clocks; E1a, E2a, A17. It runs once: run again, it keeps its rows and sends nothing | security wallet, deployer, approver, next approver |
| `approved` | claims with live approver signatures: A3c, A4b, A8f, B2b, B6b, C2b, C9b, I5, G5 | security wallet, approver |
| `issuer` | the issuer's and owner's powers: F19, H1, H2, H3, F23, D13. Waits about an hour in the middle, for two refund gifts to expire | security wallet, deployer, approver |
| `gates` | deploys the hostile gate tokens, then G1, G4, G4c | security wallet, deployer, approver |
| `accounting` | F2, I3, then a third stand-in token MOISTSc for I4 and I6, delisted at the end | security wallet, deployer, approver |
| `delay-47h`, `delay-48h` | the parts of E1 and E3 the main vault's 48 hour clock makes wait | security wallet, deployer, approver |
| `rotation-48h` | E2b, on the rotation vault | security wallet, deployer, approver, next approver |

The rotation vault and the contract-approver vault are copies of the verified GiftVault (`chains/base/contracts/src/GiftVault.sol`)
that exist only for E2 and A17. They are deployed from the exact transaction `forge create` builds in
`chains/base/contracts`, as a dry run with no key (forge create signs only with a key on its command line), and signed
inside forge; the plan checks that transaction is the vault artifact followed by the constructor arguments. Every pause,
block and delisting a phase makes is undone in the same phase.

## The time-gated phases

`delay-start` records the clocks in `chains/base/security/deployments.json`: `t0` is when the owner scheduled the security wallet as
the main vault's next approver, `t1` when it scheduled the next approver on the rotation vault. Run early, each phase
prints when it is due and sends nothing.

The live clocks started on 16 November 2026: T0 = 07:55:28 UTC and T1 = 07:55:35 UTC. Run the three phases in this
order; the times below are UTC.

| phase | due | what it does |
|---|---|---|
| `delay-47h` | T0 + 47 h, 18 Nov 2026 06:55:28; it must start before 07:53:28 | E1b: the security wallet's approval is refused; the owner schedules it again, which moves the change 48 hours out, and cancels; E3a: refused again |
| `rotation-48h` | T1 + 48 h minus 5 minutes, 18 Nov 2026 07:50:35; it must start before 07:55:05 | signs an approval with the outgoing approver, waits until 30 seconds after the switch at 07:55:35, sends it: E2b, refused; a claim approved by the next approver pays |
| `delay-48h` | T0 + 48 h + 60 s, 18 Nov 2026 07:56:28, after `delay-47h` | E3b: the security wallet's approval is refused, and the approver and pending change read back as before T0 |

If `delay-47h` has not run by T0 + 48 h (18 Nov 2026 07:55:28 UTC), the security wallet becomes the main vault's
approver at that moment, and the owner has to schedule the real approver back, which takes another 48 hours.

## Rehearsal on a local fork

Every phase can be rehearsed against a local fork first. Its results go to `chains/base/security/results/rehearsal` and never touch
the live run's files, and its waits move the fork's clock instead:

    base-anvil --fork-url https://sepolia.base.org &
    LOCAL_FORK=1 BASE_SEPOLIA_RPC=http://127.0.0.1:8545 AUDIT_RESULTS=results/rehearsal \
      AUDIT_RECORD=results/rehearsal/deployments.json sh chains/base/security/run-sepolia-attacks.sh delay-start approved
