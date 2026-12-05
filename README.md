# Hyperodds rewards contracts

Public source, tests and a read-only custody checker for proposed holder rewards on Robinhood Chain (4663).

**Not activated. Current reward ETH remains in the owner-controlled Safe. No production CRE workflow or reward settlement service has been deployed.** This repository shows the implementation under development; it does not establish that funds are locked exclusively for holders.

## Proposed custody

- `RewardsGuard` rejects Safe owner transactions, including withdrawals, configuration changes and gas-refund transfers.
- `RewardsForwarder` lets anyone forward the Safe's ETH to its immutable vault address. It has no administrator, upgrade or arbitrary-call function.
- `RewardsVault` accepts weekly allocations through a fixed settlement verifier. Claims pay the committed beneficiary, even when another caller submits them. Reserved claims cannot fund later rounds; unallocated ETH rolls forward. There is no owner withdrawal, rescue, upgrade or destination-change function.

The deployed FeeSplitter sends its holder share to the existing Safe. A proposed migration removes the old listed modules, clears the fallback handler, enables the forwarder and installs the guard last. Safe modules bypass the owner-transaction guard, so inspecting the guard alone is insufficient. Safe setup and transaction history must also exclude earlier storage manipulation that could leave hidden enabled modules.

The [Safe history review](deployments/robinhood-safe-history.md) covers the recorded observation window. It must be extended through the actual migration before activation. The live checker compares release bytecode and current settings; it does not reconstruct that history, and reports `safeHistory: "not_verified"` and `holderOnly: false`.

## Settlement options under development

The existing forecast, accuracy, holding, streak, trading-boost and cap rules must be preserved. Several inputs currently come from database records and external APIs. Authenticating forecast timing, the complete holder history, market results and trading records remains required.

The proposed managed path uses Chainlink CRE on Base and a CCIP approval message to Robinhood:

- `CreRewardRelay` accepts reports only from its fixed forwarder and workflow ID. It binds the destination chain, vault and policy, and rejects conflicting settlements for the same week.
- `CcipRewardVerifier` accepts messages only from its fixed router, source chain selector and relay. It uses the provider's default CCVs with full finality. The message carries approval; reward ETH stays on Robinhood. The sender funds CCIP fees separately.
- `RewardMessage` binds the weekly root, amount and input commitment to the vault's settlement statement. Duplicate delivery cannot create a second weekly allocation.

These are transport prototypes, not a deployed workflow or proof of authentic inputs. Chainlink administration, default CCV configuration, service availability, the fixed workflow and its data sources remain trust dependencies. The [managed settlement design](docs/reward-oracle.md) describes the remaining work and activation requirements. A workflow that only repeats the Hyperodds payout API would not authenticate its inputs independently.

`QuorumRewardVerifier` is an optional alternative, not the selected production service. It requires two of three fixed validators to sign a domain-bound settlement. Those operators must independently check eligibility and amounts; two colluding validators could approve incorrect payouts. Addresses and signatures alone do not prove operator independence.

The contracts have implementation tests and internal review, not an independent security audit. Production activation requires the completed input and settlement system, verified deployed contracts, provider delivery testing, a complete migration rehearsal and independent review. There is no admin recovery route after a correctly installed permanent lock.

## Reproduce

Use Foundry, Python 3 and Bun. Foundry installs Solidity 0.8.36 as configured. These commands do not use operator keys or broadcast transactions.

```sh
bun install --frozen-lockfile
bash build.sh
forge test --no-match-contract '.*ForkTest' -vv
bun run test
```

Fork tests operate only in local execution. Set `REWARDS_FORK_RPC` for the Safe tests on Robinhood and `REWARDS_BASE_FORK_RPC` for the actual Base router send test. Without the matching variable, that fork suite is skipped.

```sh
REWARDS_FORK_RPC=https://rpc.mainnet.chain.robinhood.com \
  forge test --match-contract RewardsSafeForkTest -vv
REWARDS_BASE_FORK_RPC=https://mainnet.base.org \
  forge test --match-contract RewardTransportForkTest -vv
```

The Safe fork suite creates test Safes using the deployed factory and checks owner, module, delegatecall and refund paths. The transport fork test submits a data-only message through the actual Base router on a local fork; it does not test real cross-chain delivery or a production CRE workflow. Local suites cover claims, reserve accounting, validator signatures, message authentication, domain separation, replay and fee handling.

`artifacts/rewards-standard-input.json` is the Solidity standard JSON input for independent compilation and explorer verification. `artifacts/rewards.json` contains ABI, creation/runtime bytecode and immutable-reference offsets. `bash build.sh` regenerates both from the public source. The standalone checker additionally uses the fixed FeeSplitter runtime and its immutable offsets in `artifacts/fee-splitter-runtime.json`.

## Check current custody

```sh
bun run check:custody -- \
  --rpc https://rpc.mainnet.chain.robinhood.com \
  --manifest deployments/robinhood-current.json
```

The CLI only reads the supplied RPC. It prints a JSON report from one pinned block and exits nonzero when the full proposed configuration is absent or does not match. A nonzero exit is expected for the current `lock: null` manifest. The checker recognizes the optional quorum implementation; managed transport prototypes are not enabled as a production verification scheme.

- [Current rewards Safe](https://robinhoodchain.blockscout.com/address/0x6d3b1f3af426360e00ebab2c0e42b1b5392a947f)
- [Current FeeSplitter](https://robinhoodchain.blockscout.com/address/0xd0a74e4e96797aa0174194d60e921937480ecab3)
- [Current manifest](deployments/robinhood-current.json): deployed addresses and runtime hashes; `lock` is null.
- [Recorded custody observation](deployments/robinhood-current-report.json): `owner_controlled` at the recorded block, not a live balance feed.

Source publication and passing tests do not activate the mainnet lock. Activation evidence must include the final deployed addresses, verified code, locking transaction, current permissions and balances, and independently checkable reward settlement.
