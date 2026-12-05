# Hyperodds rewards contracts

Public source for the proposed holder-reward custody contracts on Robinhood Chain (4663).

**Status: custody prototype, not activated. The production settlement verifier is not implemented. Current reward ETH remains in the owner-controlled Safe.** This repository is evidence of the implementation and its tests, not evidence that funds are already locked exclusively for holders.

## Custody design

- `RewardsGuard` rejects all Safe owner transactions, including withdrawals, configuration changes and gas-refund transfers.
- `RewardsForwarder` lets anyone move the Safe's ETH only to its immutable vault address. There is no admin, upgrade or arbitrary-call function.
- `RewardsVault` has no owner withdrawal, rescue, upgrade or destination-change function. It accepts weekly allocations only through its immutable settlement-verifier interface. Claims always pay the committed beneficiary, even when another caller relays them. Reserved claims cannot fund later rounds; unallocated ETH rolls forward.

The deployed FeeSplitter permanently routes its holder half to the existing Safe. The intended migration atomically removes every old spending module, clears the fallback handler, enables the sole forwarder and installs the permanent guard last. Owner keys would then be unable to recover or redirect that ETH. A guard alone is insufficient because Safe 1.4.1 module execution bypasses it.

## Unfinished settlement

The existing forecast, accuracy, minimum holding, streak, trading boost and ceiling rules must be preserved. Several inputs currently come from database records and external APIs. Authenticating the full input set, forecast timing, holdings history, market results and trading records is still required.

A Merkle root published by the team would retain the ability to fabricate payouts. The test verifier deliberately has that power and must never be treated as a production verifier. A proof of arithmetic over unauthenticated files would not resolve the problem either.

The production design must select and disclose either cryptographically authenticated inputs or an independent validator trust model. Any final verifier must bind the complete inputs, exact calculation, unique valid recipients and allocation totals. A pinned proxy runtime hash does not prevent changes to its implementation; one test demonstrates this limitation.

The custody contracts have implementation tests and internal review, not an independent security audit. Production activation requires the completed settlement system, full migration rehearsal and independent review. There is intentionally no admin recovery route once the Safe is locked.

## Reproduce

Foundry and Solidity 0.8.36 are required. No test uses an operator key or sends a transaction to mainnet.

```sh
forge build
forge test --match-contract 'Rewards(Vault|Forwarder).*' -vv
REWARDS_FORK_RPC=https://rpc.mainnet.chain.robinhood.com forge test --match-contract RewardsSafeForkTest -vv
```

The local suites contain 32 tests, including three 256-run fuzz tests. The fork suite contains 8 tests against the deployed Safe 1.4.1 factory and singleton, using newly created test Safes on the local fork. It checks owner-transaction, module, delegatecall and gas-refund bypasses, and permissionless forwarding of current and future ETH.

`artifacts/rewards-standard-input.json` is the Solidity standard JSON input for independent compilation and explorer verification. `artifacts/rewards.json` includes the ABI, bytecode and immutable-reference offsets. The generated creation and runtime bytecode were reproduced independently with solc 0.8.36.

## Current chain evidence

- [Current rewards Safe](https://robinhoodchain.blockscout.com/address/0x6d3b1f3af426360e00ebab2c0e42b1b5392a947f)
- [Current FeeSplitter](https://robinhoodchain.blockscout.com/address/0xd0a74e4e96797aa0174194d60e921937480ecab3)
- `deployments/robinhood-current.json`: current deployed addresses and runtime hashes; `lock` is null.
- `deployments/robinhood-current-report.json`: read-only observation at the recorded block, not a live balance feed. It reports `owner_controlled` and `holderOnly: false`.

Source publication, compilation and passing tests do not establish that the mainnet lock is active. The eventual evidence must include verified deployed contracts, the locking transaction, current permissions and balances, and independently verifiable reward settlement.
