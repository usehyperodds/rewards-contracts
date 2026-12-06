# Mainnet settlement without CRE

Status: UMA integration candidate, not an activated rewards lock. The user approved optimistic settlement with a 48-hour challenge window on 2026-12-06. The production payout runner remains unchanged.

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

The live submission path is not yet connected. Before activation it must retain the full signed batch and random salt durably, submit the commitment, wait for the required Base finality, and return a verifiable receipt. An unsigned HTTP acknowledgment is not sufficient acceptance evidence. The public UI must distinguish pending from accepted. All revisions must be revealed after the privacy window closes. Retry/reorg handling must not create ambiguous duplicate acceptance.

The weekly card commitment covers initial membership and terms, not later results or closing prices. Existing cutoffs can shorten during a week. Cutoff changes must be recorded with their effective ordering; previously accepted forecasts remain accepted, matching the existing service. Validate each receipt against terms effective when it was accepted, not the final cutoff in the database. Publication may be delayed: card lead time is measured from actual publication, while the holding window begins at the Monday boundary block.

The log proves commitment, time and ordering. It does not prove that the declared card, external prices or results are truthful. The public evidence and challenge process must establish those facts under the published source policy.

## Settlement adapter

`OptimisticRewardRelay` pins UMA, WETH, the input log, policy, dispute-rule document hash/URI and the CCIP destination. Its canonical human-readable claim binds the entire report, finalized input-log state and full evidence archive's SHA-256. `report.inputsHash` remains the Keccak-256 of the canonical normalized bundle; it is a separate commitment.

Anyone can propose and fund the bond. Multiple proposals for one week are allowed so a bad first proposal cannot reserve the week forever. Only a true final UMA resolution can approve a statement. Rejected proposals permit corrections; a conflicting later resolution cannot replace an already approved statement. There are no owner setters, callbacks, custom escalation manager or arbitrary-root approval functions.

Anyone can pay the quoted CCIP fee and dispatch an approved report. The existing destination verifier authenticates router, source chain and exact relay. The vault independently checks chain, policy, sequential week and available ETH before reserving an allocation. Finalized claims remain payable if new oracle settlements stop.

## Remaining production work

1. The optimistic trust model is accepted; define funded watcher coverage. UMA's [event monitor](https://github.com/UMAprotocol/protocol/tree/master/packages/monitor-v2/src/monitor-oo-v3) reports activity; it does not verify Hyperodds evidence. The existing calculator verifies supplied arithmetic, not source authenticity.
2. Freeze the exact production policy and reproducible calculation/runtime source. Complete and publish the dispute rules, including external source finality, missing-source treatment, earlier-week streak history and the opening reserve.
3. Connect card publication, cutoff changes and submission acknowledgments to the input log. Archive raw market observations, price inputs, builder files and chain ranges. Exercise omissions, reorgs, retries and unavailable data before opening a new card.
4. Deploy and verify the input log and oracle/CCIP adapters, run a real mainnet end-to-end delivery without reward funds, and establish an independently reproducible weekly check plus monitoring coverage.
5. Reconcile all legacy liabilities. Old database-only timestamps cannot be retroactively authenticated; resolve legacy payouts explicitly before the cutover. Choose the first new week only after the prospective collection path is operational.
6. Publish and rehearse the exact irreversible Safe migration, refresh its execution-history evidence, verify every deployed dependency and then obtain the required Safe owner signatures. The migration planner's reviewed-settlement registry remains empty until those concrete checks are complete.

Source publication and fork tests do not mean the lock is live. Production activation still needs the input pipeline, monitoring, funded transactions and a reviewed deployment manifest. No calendar launch promise is made from provider availability alone.

## Alternatives considered

Self-service TEE hosting can start without CRE approval, but requires a new attestation/key registry, immutable program configuration, rollback protection and the same input pipeline. Existing verifier components often retain provider or administrator controls. It is not the shortest reviewed path for this release. CRE can later run an additional checker, proposer or challenger against the same permissionless UMA interface. It does not need a separate authority to approve vault settlements. CCIP is already the Chainlink transport dependency. An either-or oracle approval fallback would weaken the settlement guarantee, while requiring both would reintroduce the CRE access dependency.
