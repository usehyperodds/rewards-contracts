# Mainnet settlement without CRE

Status: all six production contracts are deployed and source-verified on Base and Robinhood. The input service code and settlement monitor are deployed, but new input publishing is on hold while complete trading execution evidence is verified. The rewards lock is not activated; reward ETH remains in the owner-controlled Safe. The isolated mainnet probe's 48-hour challenge window ends on 2026-12-08 at 02:05:55 UTC. That deadline does not activate the lock: actual UMA finalization, CCIP delivery, probe settlement, complete source evidence and the reviewed Safe migration remain required. See the [deployment evidence](../../contracts/deployments/mainnet-uma-2026-12-06.json).

The replacement relay pins version 2 rules for complete official node-fill archives. Validation found that available daily builder CSVs can omit later fills; the former CSV-rules deployment is retired before activation. The financial policy is unchanged. The public archive example provides raw bytes, checksums and a reproducible verifier, while independent source comparison remains required. Historical runtime checks remain dated observations, not proof that publishing or source verification is ready now. The legacy 2026-11-30 week remains enabled for its normal 2026-12-07 06:00 UTC run; its observed zero accepted forecasts call for a fee split and rollover under the existing rules.

## Proposed route

Publish timestamped input commitments on Base, propose a complete weekly payout to UMA's Optimistic Oracle V3, and send a true final resolution through the existing Base-to-Robinhood CCIP route. Reward ETH stays on Robinhood. No CRE account or CRE deployment approval is involved.

UMA accepts undisputed assertions automatically. It does not promise that somebody independently checks every proposal. An operating verification/challenge process, public evidence and matching disputer capital are essential parts of this design. A false assertion that nobody disputes can authorize a false allocation. UMA voters and governance, external market sources and CCIP remain disclosed trust dependencies.

The EVM integration is permissionless with a supported identifier and collateral, using no escalation manager. The [ASSERT_TRUTH2 specification](https://github.com/UMAprotocol/UMIPs/blob/master/UMIPs/umip-191.md) permits custom factual/computation claims without application-specific governance approval. It requires false or unresolvable claims to resolve false.

## Verified service configuration

Read-only observations on 2026-12-06, Base block 66621831:

| Setting | Value |
| --- | --- |
| Chain | Base, 8453 |
| OptimisticOracleV3 | `0x2aBf1Bd76655de80eDB3086114315Eec75AF500c` |
| Identifier | `ASSERT_TRUTH2` |
| Bond collateral | WETH, `0x4200000000000000000000000000000000000006` |
| Observed oracle minimum bond | 0.11 WETH |
| Proposed challenge period | 48 hours |
| Base CCIP router | `0x881e3A65B4d4a04dD529061dd0071cf975F58bCD` |
| Destination selector | `6180753054346818345` |
| Destination chain | Robinhood, 4663 |

The oracle address matches the [official deployment registry](https://github.com/UMAprotocol/protocol/blob/master/packages/core/networks/8453.json). Do not use `assertTruthWithDefaults`: `ASSERT_TRUTH` is retired and the observed default collateral was deprecated USDbC. Use explicit `assertTruth` parameters. See [identifier migration](https://github.com/UMAprotocol/uma-docs/blob/master/developers/optimistic-oracle-v3/assert_truth-deprecation.md).

The candidate requires a WETH bond at least as large as the declared ETH payout, the constructor's minimum and UMA's live minimum. Bonds and CCIP fees are funded separately from rewards. A challenger needs the same bond. Higher bonds discourage some attacks but also make challenges harder to fund; they do not replace monitoring. [Bond and challenge guidance](https://github.com/UMAprotocol/uma-docs/blob/master/developers/setting-custom-bond-and-liveness-parameters.md)

Disputed payouts can take substantially longer than 48 hours. Base disputes use cross-chain oracle relays and Ethereum voting. Canonical withdrawal delays apply; an optional expedited request on Ethereum carried a 3,000 UMA final fee at Ethereum block 26567394, plus gas. No fixed end-to-end resolution time is promised. [Cross-chain oracle implementation](https://github.com/UMAprotocol/protocol/tree/master/packages/core/contracts/cross-chain-oracle)

## Input acceptance and privacy

`RewardInputLog` is an immutable Base contract with a fixed application publisher, policy hash and first week. It records an initial card hash, salted signed-batch commitments and cutoff-update commitments. Forecasts and cutoff updates share a sequence and rolling hash. A week's log stops accepting entries at the following Monday without requiring a publisher transaction.

The publisher can censor submissions, stop publishing or commit unrecoverable data. It cannot change an earlier log entry or backdate a receipt. Every logged record must be revealed and checked; a missing or invalid record blocks the entire week's settlement. Because the vault advances sequentially, one unrecoverable week can permanently stop all later settlements. Existing finalized claims remain payable. Silently excluding an inconvenient record is forbidden. This exposes an explicit availability dependency on the application, not an allocation override.

When enabled, the submission path retains each full signed batch and random salt durably, stores signed transaction bytes before broadcast, and waits for canonical Base finality before accepting a forecast. The UI distinguishes pending from accepted, retries the original signed payload and provides a downloadable receipt. The queue checks ambiguous nonce consumption against finalized contract state before declaring a transaction replaced. Frozen cards recover without resampling. Publication uses a dedicated gas-funded Base key; a stuck transaction still requires operational reconciliation. All revisions must be revealed after the privacy window closes.

The weekly card commitment covers initial membership and terms, not later results or closing prices. Existing cutoffs can shorten during a week. Cutoff changes must be recorded with their effective ordering; previously accepted forecasts remain accepted, matching the existing service. Validate each receipt against terms effective when it was accepted, not the final cutoff in the database. Publication may be delayed: card lead time is measured from actual publication, while the holding window begins at the Monday boundary block.

The log proves commitment, time and ordering. It does not prove that the declared card, external prices or results are truthful. The public evidence and challenge process must establish those facts under the published source policy.

## Settlement adapter

`OptimisticRewardRelay` pins UMA, WETH, the input log, policy, dispute-rule document hash/URI and the CCIP destination. Its canonical human-readable claim binds the entire report, finalized input-log state and full evidence archive's SHA-256. `report.inputsHash` remains the Keccak-256 of the canonical normalized bundle; it is a separate commitment.

Anyone can propose and fund the bond. Multiple proposals for one week are allowed so a bad first proposal cannot reserve the week forever. Only a true final UMA resolution can approve a statement. Rejected proposals permit corrections; a conflicting later resolution cannot replace an already approved statement. There are no owner setters, callbacks, custom escalation manager or arbitrary-root approval functions.

Anyone can pay the quoted CCIP fee and dispatch an approved report. The existing destination verifier authenticates router, source chain and exact relay. The vault independently checks chain, policy, sequential week and available ETH before reserving an allocation. Finalized claims remain payable if new oracle settlements stop.

## Public verification tools

The read-only input verifier checks the known input-log runtime, immutable settings, finalized block hashes, complete event sequence, signed forecast preimages and their effective deadlines. It does not authenticate external market data or prove that the declared candidate universe is complete.

The read-only assertion checker binds the exact archive bytes to the UMA assertion, checks relay code and immutable settings, reconstructs the payout root and verifies the public input log. It always reports `sourceAuthenticity: "not_verified"` and `safeToApprove: false`: matching signatures, hashes and arithmetic are not enough to validate market results, source completeness or trading volume. It accepts a local file and explicit RPC, and never fetches a proposal URI or sends a transaction.

The production parameters observed on 2026-12-06 are recorded in `deployments/robinhood-payout-policy.json` in the public repository. Their canonical policy hash is `0x83e49a75357124503f455e319d01b90140675b0340a53539ed7867e55d8820ad`. This observation includes the live wallet exclusions and the existing fee-wallet exclusion; it does not activate a new policy onchain.

## Using UMA and Chainlink together

The launch path uses UMA for settlement and Chainlink CCIP for message delivery. CRE can later independently inspect the same public inputs and publish its findings, fund a proposal through the permissionless relay, or trigger a funded challenge before UMA's deadline. A CRE report consumer and operating budget would be needed for those automated writes. No CRE checker is deployed yet.

CRE would use the same UMA settlement process, with no change to the vault or its immutable verifier. It can provide another way to propose or check evidence if the application worker is unavailable. It cannot replace missing source data, bypass UMA's dispute process or rescue a halted CCIP lane. An either-or approval route would let the weaker authority release rewards; requiring approval from both would block launch on CRE access. Neither route is part of the selected design.

## Remaining production work

1. The optimistic trust model is accepted; define funded watcher coverage. UMA's [event monitor](https://github.com/UMAprotocol/protocol/tree/master/packages/monitor-v2/src/monitor-oo-v3) reports activity; it does not verify Hyperodds evidence. The existing calculator verifies supplied arithmetic, not source authenticity.
2. Review the observed production policy and reproducible calculation/runtime source. Complete and publish the dispute rules, including external source finality, missing-source treatment, earlier-week streak history and the opening reserve.
3. Keep new input publishing on hold until complete trading execution evidence is available and verified under the pinned source policy. Complete the source review for market observations, price inputs, builder files and chain ranges before enabling the first card. The database-only exporter does not authenticate historical observations.
4. Finish the isolated real UMA-to-CCIP mainnet probe after its challenge deadline, without reward funds. Keep the public archives, independent weekly source review and funded monitoring process operational.
5. Reconcile the legacy week of 2026-11-30. It had no accepted forecasts, so it rolls over, and its fee split ran on 2026-12-07 at 06:00:39 UTC in Robinhood Chain transaction `0xe75cc482e9e4c67dc828539da50968c64726ea0a799999d8da05acc8f9fd0c9a`, using nonce 17 of the deployer account. Keep the allowance module enabled until the payout service has finished that week, and build later probe transactions from the account's current nonce on each chain.
6. Publish and rehearse the exact irreversible Safe migration, refresh its execution-history evidence, verify every deployed dependency and then obtain the required Safe owner signatures. The migration planner's reviewed-settlement registry remains empty until those concrete checks are complete.

Source publication and fork tests do not mean the lock is live. Production activation still needs the input pipeline, monitoring, funded transactions and a reviewed deployment manifest. No calendar launch promise is made from provider availability alone.

## Alternatives considered

Self-service TEE hosting can start without CRE approval, but requires a new attestation/key registry, immutable program configuration, rollback protection and the same input pipeline. Existing verifier components often retain provider or administrator controls. It is not the shortest reviewed path for this release. CRE can later run an additional checker, proposer or challenger against the same permissionless UMA interface. It does not need a separate authority to approve vault settlements. CCIP is already the Chainlink transport dependency. An either-or oracle approval fallback would weaken the settlement guarantee, while requiring both would reintroduce the CRE access dependency.
