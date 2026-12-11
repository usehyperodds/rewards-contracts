# Hyperodds rewards contracts

Public source, tests and read-only verification tools for holder rewards on Base (8453) and Robinhood Chain (4663).

**Six production contracts are deployed and source-verified. The reward lock is not activated.** Current reward ETH remains in the owner-controlled Safe. The service code and settlement monitor are deployed, but new input publishing is on hold while complete trading execution evidence is verified. CRE is not part of this deployment.

[Deployment addresses, transactions and bytecode evidence](deployments/mainnet-uma-2026-12-06.json) · [Verified vault source](https://sourcify.dev/server/v2/contract/4663/0x76F831c33759508f5E703e3e5658C941eA332A85).

The new relay commits the exact [version 2 rules](deployments/reward-rules-v2.md), using complete official node-fill archives while preserving the financial policy. The [reproducible archive example](builder-sources/2026-11-30/README.md) and [immutable raw release](https://github.com/usehyperodds/rewards-contracts/releases/tag/builder-archive-validation-2026-11-30) expose the bytes and verifier publicly. The prior [CSV-rules deployment](deployments/mainnet-uma-2026-12-06-csv-retired.json) is retired before activation. Its [dated runtime checks](deployments/runtime-readiness-2026-12-06.json) are historical observations; application migration to the new domain and release of the publishing hold remain separate steps.

The [isolated mainnet test assertion](smoke-tests/2026-12-06/mainnet-assertion.json) is submitted. Its 48-hour UMA challenge window expires on **2026-12-08 at 02:05:55 UTC**. The test allocates zero rewards and uses separate contracts. [Pinned chain observations](smoke-tests/2026-12-06/mainnet-verification.json) confirm the pending assertion, the funded input publisher and the unchanged production Safe. The 0.11 WETH challenge reserve is held by the deployer account `0x40721db38cdfabf25a77a5638f1add35d7e4159a`. UMA finalization and Chainlink CCIP delivery remain pending.

That deadline does not activate the production lock. Complete source evidence, the live UMA-to-CCIP test and the reviewed permanent Safe migration remain separate requirements. The legacy week of 2026-11-30 had zero observed accepted forecasts, so it rolls over under the existing rules. Its fee split ran on 2026-12-07 at 06:00:39 UTC in Robinhood Chain transaction `0xe75cc482e9e4c67dc828539da50968c64726ea0a799999d8da05acc8f9fd0c9a` and sent 0.122787 ETH to the rewards Safe.

The earlier UMA/CCIP deployment is retired before activation. Its Base relay `0x5d59fce739577c0d9fcd629621405badbe158f1f`, Robinhood verifier `0xb99f1ee0b1cf65a763619f1af6d78953307eab06` and vault `0x02144e77780d3cc608cb90bc3adaaea01dc5e37d` must not be used for production rewards. The current deployment record above replaces this stack and pins the retained source release and exact rules hash.

## Proposed custody

- `RewardsGuard` rejects Safe owner transactions, including withdrawals, configuration changes and gas-refund transfers.
- `RewardsForwarder` lets anyone forward the Safe's ETH to its immutable vault address. It has no administrator, upgrade or arbitrary-call function.
- `RewardsVault` accepts weekly allocations through a fixed settlement verifier. Claims pay the committed beneficiary, even when another caller submits them. Reserved claims cannot fund later rounds; unallocated ETH rolls forward. There is no owner withdrawal, rescue, upgrade or destination-change function.

The deployed FeeSplitter sends its holder share to the existing Safe. A proposed migration removes the old listed modules, clears the fallback handler, enables the forwarder and installs the guard last. Safe modules bypass the owner-transaction guard, so inspecting the guard alone is insufficient. Safe setup and transaction history must also exclude earlier storage manipulation that could leave hidden enabled modules.

The [Safe history review](deployments/robinhood-safe-history.md) covers the recorded observation window. It must be extended through the actual migration before activation. The live checker compares release bytecode and current settings; it does not reconstruct that history, and reports `safeHistory: "not_verified"` and `holderOnly: false`.

## Settlement options under development

The existing forecast, accuracy, holding, streak, trading-boost and cap rules are preserved in the published calculator. Several inputs currently come from database records and external APIs. Authenticating forecast timing, the complete holder history, market results and trading records remains required.

The current no-CRE candidate uses UMA on Base and CCIP approval messages to Robinhood:

- `OptimisticRewardRelay` creates explicit `ASSERT_TRUTH2` assertions, with WETH bonds at least as large as the declared payout. Only a true final oracle resolution authorizes delivery. Undisputed assertions are accepted automatically; active, funded challenge coverage is required.
- `RewardInputLog` commits the initial card, opaque signed forecasts and cutoff updates in public order. Every input must be revealed after the privacy window. The application publisher can censor or permanently halt new settlements, but cannot rewrite old entries. Inclusion windows prevent delayed transactions from recording expired forecasts.
- The proposed production challenge period is 48 hours. Disputes can take longer. UMA governance, voters, external sources and CCIP remain explicit trust dependencies.

The [no-CRE implementation plan](docs/optimistic-rewards.md) describes the remaining input-pipeline, watcher and activation work. The deployed contracts are not yet activated as the production reward system. CRE can later act as another checker, proposer or challenger without gaining a separate vault-approval path.

The earlier CRE transport candidate remains available for review:

- `CreRewardRelay` accepts reports only from its fixed forwarder and workflow ID. It binds the destination chain, vault and policy, and rejects conflicting settlements for the same week.
- `CcipRewardVerifier` accepts messages only from its fixed router, source chain selector and relay. It uses the provider's default CCVs with full finality. The message carries approval; reward ETH stays on Robinhood. The sender funds CCIP fees separately.
- `RewardMessage` binds the weekly root, amount and input commitment to the vault's settlement statement. Duplicate delivery cannot create a second weekly allocation.

The CRE contracts are transport prototypes, not a deployed workflow or proof of authentic inputs. Chainlink administration, default CCV configuration, service availability, the fixed workflow and its data sources remain trust dependencies. The [managed settlement design](docs/reward-oracle.md) describes the remaining work and activation requirements. A workflow that only repeats the Hyperodds payout API would not authenticate its inputs independently.

`QuorumRewardVerifier` is an optional alternative, not the selected production service. It requires two of three fixed validators to sign a domain-bound settlement. Those operators must independently check eligibility and amounts; two colluding validators could approve incorrect payouts. Addresses and signatures alone do not prove operator independence.

The contracts have implementation tests and internal review, not an independent security audit. Production activation requires the completed input and settlement system, verified deployed contracts, provider delivery testing, a complete migration rehearsal and independent review. There is no admin recovery route after a correctly installed permanent lock.

The deployed relay pins [version 2 dispute rules](deployments/reward-rules-v2.md) at SHA-256 `0xafd569a548f91327355f23b96cae4cc8e21ddf013eef5c14527883eb4c134ace`. The [version 1 rules](deployments/reward-rules-v1.md) remain available for the retired deployment history.

## Rewards as stock tokens

`StockSwapper` lets a holder spend a claimed reward on a Robinhood stock token. A wallet calls `RewardsVault.claim(week, holder, amount, proof)`, which pays the week's ETH to the holder, then `StockSwapper.swap` with that amount as value, batching the two calls when it can. The week, amount and proof come from the settled allocation; `tools/payout.ts` shows how proofs are built. In an atomic batch a failed swap undoes the claim. `RewardsVault` is not modified. The swapper is not deployed yet.

`swap(token, path, minOut, recipient, deadline)` passes the ETH sent to SwapRouter02, which wraps it and sells all of it along a Uniswap v3 path. The last pool pays `token` directly to `recipient`. The call reverts unless:

- some ETH is sent and the deadline, in unix seconds, has not passed;
- the path starts at WETH and ends at `token`, and `token` is on the allowlist;
- the recipient is not zero, 1 or 2 (addresses the router reads as aliases), the swapper or the router;
- the whole amount sells, since a pool that runs dry leaves ETH or an intermediate token in the router;
- the recipient's balance rises by at least `minOut`, which must be above zero.

The path is Uniswap's packed encoding: `abi.encodePacked(WETH, uint24 fee, token)` for one hop, with another `uint24 fee, address` pair for each further hop. Robinhood stock tokens have 18 decimals, and `minOut` is in those base units. Take it from QuoterV2's `quoteExactInput` for the exact path and amount, less the slippage the holder accepts. `minOut` is the only price protection, so compare quotes across fee tiers and through USDG and use the best route: a thin pool fills at a poor price without reverting. `PartialFill` covers a different case, a pool that runs out of liquidity, which a quote does not reveal. A hop through a pool that does not exist reverts without data.

A successful swap emits `Swapped(payer, token, recipient, amountIn, amountOut)`, where `amountOut` is what the recipient received. Refusals are custom errors: `Expired`, `InvalidAmount` (no ETH sent), `InvalidMinOut`, `InvalidRecipient`, `TokenNotAllowed(token)`, `InvalidPath`, `PartialFill`, `InsufficientOutput(amountOut, minOut)` and `ReentrantCall`. If Robinhood has paused the token or blocked the recipient, the pool's payout fails and the swap reverts with Uniswap's `TF`. After `forge build`, the ABI is in `out/StockSwapper.sol/StockSwapper.json`.

The constructor is `StockSwapper(router, tokens)`. It reads WETH from the router, allows exactly `tokens` and emits `TokenAllowed(token)` for each, in order. It reverts with `InvalidConfiguration` for a router without code or an empty list, `InvalidToken(token)` for an address without code or WETH, and `DuplicateToken(token)` for a repeat. The list never changes: there is no admin, no upgrade path and no way to move funds, so a different list means a new deployment. The contract keeps no balance between calls. Plain ETH transfers revert, and anything else sent to it by mistake stays there.

`scripts/stock-swapper-deploy.ts` prints what a deployment would send. It reads the compiled contract from `out/`, takes the router and a JSON allowlist (sorted by symbol, checksummed addresses) and prints the constructor arguments, the creation and init code hashes and the allowlist's sha256. With `--rpc` it also simulates the creation on Robinhood Chain and prints the runtime code hash to compare with the deployed contract. It takes no key and sends no transaction.

```sh
forge build
bun scripts/stock-swapper-deploy.ts --router 0xcaf681a66d020601342297493863e78c959e5cb2 \
  --allowlist allowlist.json --sha256 <expected> --rpc https://rpc.mainnet.chain.robinhood.com
```

Contracts the swapper uses on Robinhood Chain:

| Contract | Address |
| --- | --- |
| SwapRouter02 | `0xcaf681a66d020601342297493863e78c959e5cb2` |
| QuoterV2 | `0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7` |
| UniswapV3Factory | `0x1f7d7550b1b028f7571e69a784071f0205fd2efa` |
| WETH | `0x0bd7d308f8e1639fab988df18a8011f41eacad73` |

## Stock settlement records

`StockSettlementLog` keeps a public record, on Robinhood Chain, of how each HIP-4 stock market settled against Chainlink's price for that stock on the same chain. Hyperodds checks every settled market whose underlying has a Chainlink feed: it reads the feed's round in effect at the market's price time and compares that answer with the side HIP-4 settled to. For stock markets on a Robinhood Chain feed, it then writes the check here, once per market. The log is not deployed yet.

The publisher calls `record(uint64 outcome, bytes32 symbol, int256 strike, uint64 priceTime, uint8 side, address feed, uint80 roundId, uint8 verdict)`. The contract reads the round from the feed itself, so the answer in a record is always the feed's. Each record is one `Recorded` event:

| Field | Meaning |
| --- | --- |
| `outcome` (indexed) | The HIP-4 outcome id. |
| `symbol` (indexed) | The stock's ticker without the HIP-3 dex prefix (`NVDA` for `xyz:NVDA`), left-aligned in a `bytes32`: an uppercase letter, then uppercase letters, digits and dots, then zero bytes. |
| `feed` (indexed) | The Chainlink proxy read on Robinhood Chain. |
| `strike` | The market's strike, in the feed's units: `decimals` places. |
| `decimals` | The feed's `decimals()` when the record was written. |
| `priceTime` | When the market's price was taken, in unix seconds. |
| `side` | The side HIP-4 settled to: `0` Yes, `1` No. |
| `roundId` | The round in effect at `priceTime`, or zero when the publisher names none (Hyperodds sends zero only when the feed had no round before the price time). |
| `answer` | That round's answer, read from the feed. Zero when there is no round. |
| `verdict` | `0` agrees, `1` other side, `2` too close to call, `3` not checkable. |

The markets are "above" markets: Yes when the price at `priceTime` is above the strike, so an answer equal to the strike reads as No. The feed can differ from the price HIP-4 settles on, lag by up to its heartbeat and stop outside market hours. Hyperodds marks a strike near the answer, or a round older than the heartbeat, as too close to call, and a price time well after the close as not checkable. The contract cannot see those inputs. For "agrees" and "other side" it checks only that the answer and strike put the market on that side.

Before writing, the contract requires that:

- the round id carries a phase (`roundId >> 64` is not zero), the round exists on the feed with a positive answer, was written at or before `priceTime`, and the next round in the same phase was written after `priceTime` or does not exist yet;
- a record without a round is "not checkable";
- the feed answers `decimals()`, the strike is positive, the price time is not zero or in the future, and the ticker has the form above.

Chainlink numbers a proxy's rounds `phaseId << 64 | aggregatorRound`. When a feed moves to a new phase (`phaseId()` on the proxy goes up), the contract sees only the recorded round's phase, so it cannot tell whether the new phase's first round came before the price time. The feed address is the publisher's to choose: check that it is Chainlink's proxy for the stock on [data.chain.link](https://data.chain.link/feeds/robinhood/mainnet). Descriptions vary (`RHNVDA / USD`, `Robinhood SPCX / USD`), so match the proxy by its address.

A record for outcome 65536, "NVDA above 132.76 at Dec 10 21:00 UTC", settled No, read on the NVDA feed (8 decimals, so `cast parse-units 132.76 8` gives the strike):

```sh
cast send <log> "record(uint64,bytes32,int256,uint64,uint8,address,uint80,uint8)" \
  65536 $(cast --format-bytes32-string NVDA) 13276000000 1796936400 1 \
  0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15 18446744073709554757 0 \
  --rpc-url https://rpc.mainnet.chain.robinhood.com --private-key <publisher key>
```

`priceTime` is unix seconds: `date -u -d '2026-12-10 21:00:00' +%s` gives 1796936400 (on macOS, `date -u -j -f '%Y-%m-%d %H:%M:%S' '2026-12-10 21:00:00' +%s`).

A strike in the wrong units is refused only when it puts the market on the wrong side of an "agrees" or "other side" verdict (`VerdictContradicted`); compare it with `decimals` when reading. A side above 1 or a verdict above 3 reverts without data: the ABI decoder refuses it before the contract runs.

To find a market's record, filter `Recorded` logs on the log's address and the outcome:

```sh
cast logs --address <log> --from-block <start> --to-block <start + 9999999> \
  "Recorded(uint64 indexed,bytes32 indexed,address indexed,int256,uint8,uint64,uint8,uint80,int256,uint8)" 65536 \
  --rpc-url https://rpc.mainnet.chain.robinhood.com
cast decode-abi "f()(int256,uint8,uint64,uint8,uint80,int256,uint8)" <data>
```

The signature needs `indexed` on the first three fields, or the outcome is not used as a filter. Topic 0 is `0x73ec75698d99a8889f2ae60850052c3c3d728fa33fcba648d6c6c2df3fc279ea`, topic 1 the outcome, topic 2 the ticker and topic 3 the feed; the data decodes as `(int256,uint8,uint64,uint8,uint80,int256,uint8)`, and `cast parse-bytes32-string` reads topic 2. The public RPC allows 10,000,000 blocks per log query, about 12 days on this chain, so search from the deployment block in steps of that size. `recordedAt(outcome)` returns the unix time a market was recorded, or zero.

To check a record, read its round and the next one on the feed it names:

```sh
cast call <feed> "getRoundData(uint80)(uint80,int256,uint256,uint256,uint80)" <roundId> \
  --rpc-url https://rpc.mainnet.chain.robinhood.com
```

The answer must match the record and its `updatedAt` (the fourth value) must be at or before `priceTime`. The next round, `roundId + 1`, must have been written after `priceTime`; if the recorded round is the phase's latest, the next id answers with zero times or reverts. Round ids overflow shell arithmetic, so compute the next one with `echo '<roundId> + 1' | bc`. If `phaseId()` is above the recorded round's phase (`cast shr <roundId> 64`), also read the next phase's first round, `(phase + 1) << 64 | 1`.

Only the publisher fixed at deployment can write. A second record for an outcome reverts with `AlreadyRecorded(outcome)`. Other refusals: `Unauthorized`, `InvalidSymbol`, `InvalidStrike` (zero or negative), `InvalidPriceTime` (zero or in the future), `InvalidFeed` (no `decimals()` that fits a `uint8`; any token passes this, so the feed is the reader's to check), `InvalidRound` (no phase in the id, no such round or no positive answer for it, or a zero round with any verdict but "not checkable"), `RoundNotInEffect` and `VerdictContradicted`. The constructor reverts with `InvalidPublisher` for the zero address. Selectors: `InvalidPublisher` 0x28eaff96, `Unauthorized` 0x82b42900, `AlreadyRecorded` 0xf6b9daca, `InvalidSymbol` 0x04119bc4, `InvalidStrike` 0x9a5818d8, `InvalidPriceTime` 0xc6003fa4, `InvalidFeed` 0x1f86e170, `InvalidRound` 0xa2b52a54, `RoundNotInEffect` 0x70ce7eb5, `VerdictContradicted` 0x170cb100. There is no admin, upgrade path or way to change or remove a record, and the contract holds no funds. The publisher can stop writing or leave markets out; it cannot rewrite what is there.

`scripts/stock-settlement-log-deploy.ts` prints the constructor arguments and code hashes for a given publisher. With `--rpc` it simulates the creation on Robinhood Chain and estimates the deployment and one record. It takes no key and sends no transaction. The deployment itself is one creation transaction with the publisher as the only argument:

```sh
forge build
bun scripts/stock-settlement-log-deploy.ts --publisher <address> --rpc https://rpc.mainnet.chain.robinhood.com
forge create src/StockSettlementLog.sol:StockSettlementLog --rpc-url https://rpc.mainnet.chain.robinhood.com \
  --private-key <deployer key> --broadcast --constructor-args <publisher>
```

`forge create` reads every argument after `--constructor-args` as a constructor argument, so it goes last. The release artifacts under `artifacts/` do not include `StockSettlementLog`; compile it from `src/` with the settings in `foundry.toml`.

## Reproduce

Use Foundry, Python 3 and Bun. Foundry installs Solidity 0.8.36 as configured. These commands do not use operator keys or broadcast transactions.

```sh
bun install --frozen-lockfile
bash build.sh
forge test --no-match-contract '.*ForkTest' -vv
bun run test
```

Fork tests operate only in local execution. Set `REWARDS_FORK_RPC` for the Safe, stock swapper and stock settlement log tests on Robinhood and `REWARDS_BASE_FORK_RPC` for the actual Base router send test. Without the matching variable, that fork suite is skipped.

```sh
REWARDS_FORK_RPC=https://rpc.mainnet.chain.robinhood.com \
  forge test --match-contract '(RewardsSafe|StockSwapper|StockSettlementLog)ForkTest' -vv
REWARDS_BASE_FORK_RPC=https://mainnet.base.org \
  forge test --match-contract '(RewardTransport|OptimisticRewardRelay)ForkTest' -vv
```

The Safe fork suite creates test Safes using the deployed factory and checks owner, module, delegatecall and refund paths. The UMA fork suite checks the current identifier/collateral and a real OOv3 assertion, challenge period, settlement and bond refund. It uses synthetic evidence and does not validate production reward inputs. The transport fork test submits a data-only message through the actual Base router on a local fork; it does not test real cross-chain delivery or a production CRE workflow. Local suites cover claims, reserve accounting, validator signatures, message authentication, domain separation, replay and fee handling.

The stock swapper fork suite delivers a test settlement to the live vault through the verifier's CCIP router, claims it for fresh holders, buys NVDA, TSLA and SPY at the amounts QuoterV2 gives and checks refusals, including a reentry attempt from a real pool. It runs at the RPC's latest block. The stock settlement log fork suite records four stock markets settled in December 2026 (two that agree, one too close to call, one not checkable) from a fresh publisher key, reads each record's round back from the live Chainlink feed and checks the answer and that the round was in effect at the price time. It also checks the refusals of a non-publisher, a duplicate, a round written after the price time, a superseded round, a round the feed does not have and a contradicted verdict. To pin a block, run `anvil --fork-url <rpc> --fork-block-number <n>` against an archive RPC and point `REWARDS_FORK_RPC` at it; the public endpoint keeps only recent state.

`artifacts/rewards-standard-input.json` is the Solidity standard JSON input for independent compilation and explorer verification. `artifacts/rewards.json` contains ABI, creation/runtime bytecode and immutable-reference offsets. `bash build.sh` regenerates both from the public source. The standalone checker additionally uses the fixed FeeSplitter runtime and its immutable offsets in `artifacts/fee-splitter-runtime.json`.

## Recompute an allocation

`tools/settlement.ts` and `tools/payout.ts` publish the existing payout-v3 calculation, canonical input commitment and claim proof construction. Supply an independently obtained policy hash:

```sh
bun scripts/settlement.ts --bundle bundle.json --policy-hash 0x... --proposal proposal.json
```

This checks arithmetic over supplied inputs. It does not authenticate external data, prove complete acceptance history or certify a proposal for UMA. The report explicitly separates those missing checks. The public calculator's 29 tests include allocations, caps, rounding, reserve handling, canonicalization, domain binding and proof verification.

## Verify input receipts and review an assertion

The input verifier reconstructs complete signed forecast and cutoff history against finalized Base logs and this release's bytecode:

```sh
bun scripts/input-evidence.ts --rpc https://mainnet.base.org --archive revealed-inputs.json
```

The assertion checker also binds the exact local archive bytes to an actual UMA claim and checks the relay, report, payout arithmetic and input receipts:

```sh
bun scripts/assertion.ts --rpc https://mainnet.base.org \
  --relay 0x... --assertion 0x... --policy-hash 0x... \
  --from-block 0 --archive assertion-archive.json
```

Use the actual relay deployment block for `--from-block` and obtain the expected policy hash independently. The assertion archive is the strict JSON container `{version: 1, bundle: SettlementBundle, inputs: InputEvidence}`. Its exact bytes are committed by SHA-256; the normalized calculation bundle has a separate Keccak commitment. The checker reads only the supplied local file and RPC. It does not retrieve the proposal's URI or send any transaction.

A matching report still returns `safeToApprove: false` and `sourceAuthenticity: "not_verified"`. These tools establish signatures, ordering and calculation; independently authenticating market results, source completeness, balances, prices and builder fills remains necessary before approving a payout. The production parameter observation is in [the policy file](deployments/robinhood-payout-policy.json), with hash `0x83e49a75357124503f455e319d01b90140675b0340a53539ed7867e55d8820ad`.

## Check current custody

```sh
bun run check:custody -- \
  --rpc https://rpc.mainnet.chain.robinhood.com \
  --base-rpc https://base-rpc.publicnode.com \
  --manifest deployments/robinhood-current.json
```

The CLI only reads the supplied RPCs and prints a JSON report. It reads each chain at one block behind the newest, 256 blocks on Robinhood Chain and 32 on Base, because load-balanced RPCs can announce a head that some of their backends do not have yet. It fails if a block hash changes during the reads. The current manifest describes the expected deployed lock configuration; installing or publishing it does not activate that configuration onchain. The checker recognizes the optional quorum implementation and the UMA/CCIP implementation. `--base-rpc` is required when the manifest's verifier model is `uma_ccip`, as it is in the current manifest; the check then verifies both chains, including the fixed publisher, oracle, routers, peer addresses, policy and 48-hour challenge window. Matching code still does not establish authentic allocations or complete Safe history.

| Exit | Meaning |
| --- | --- |
| 0 | Custody matches the manifest. |
| 1 | The check completed and custody does not match the manifest. The report is on stdout. This is the expected result while the Safe remains owner-controlled, with `custody` reading `owner_controlled`. |
| 2 | Invalid arguments, manifest or RPC chain. The reason is on stderr. |
| 3 | An RPC read failed or the chain changed during the reads. The message on stderr leaves out the RPC URL. Run it again or use another RPC. |

- [Current rewards Safe](https://robinhoodchain.blockscout.com/address/0x6d3b1f3af426360e00ebab2c0e42b1b5392a947f)
- [Current FeeSplitter](https://robinhoodchain.blockscout.com/address/0xd0a74e4e96797aa0174194d60e921937480ecab3)
- [Expected custody manifest](deployments/robinhood-current.json): deployed addresses, runtime hashes and the reviewed lock configuration. Live chain checks must match before the checker reports `matches_manifest`; this is not a declaration that the lock is active.
- [Recorded custody observation](deployments/robinhood-current-report.json): `owner_controlled` at the recorded block, not a live balance feed.

Source publication and passing tests do not activate the mainnet lock. Activation evidence must include the final deployed addresses, verified code, locking transaction, current permissions and balances, and independently checkable reward settlement.
