# Safe creation and execution history

This is a bounded public-chain provenance check, not an independent audit or a statement that rewards are locked. The Safe remains owner-controlled.

The accompanying JSON records Robinhood Chain block **131021145**, hash `0xfa151391bf91a28efe72d1df202c6d67f5d1176c1dd22ff162a6b9126dc908ea`. Its block hash was read again after collection and had not changed.

## Creation provenance

The Safe was created successfully at block **129296663** in [this transaction](https://robinhoodchain.blockscout.com/tx/0x0345af6377fd73be2a70e34564d1a875a14793a773eb5c2b4d8c08377b496143). The transaction calls `createProxyWithNonce` on the canonical SafeProxyFactory 1.4.1. The receipt contains its `ProxyCreation` event for this Safe and the expected SafeL2 1.4.1 singleton.

The CREATE2 address was independently recomputed from the factory address, its proxy creation code, singleton, initializer and salt nonce zero. It equals `0x6d3b1f3af426360e00ebab2c0e42b1b5392a947f`. Successful CREATE2 through the canonical factory establishes fresh proxy storage; it is not merely evidence that someone emitted a setup event.

The setup calldata specifies the expected three owners, threshold two, a zero initialization target, empty initialization data, the canonical compatibility fallback handler and zero payment. There is no setup delegatecall to arbitrary code. Current factory, singleton and fallback-handler runtime hashes match the official Safe 1.4.1 deployment metadata linked in the JSON.

## Complete bounded execution log scan

One address-filtered `eth_getLogs` request covered every block from creation through the pinned block, without a topic filter. The range is below the RPC's 10,000,000-block limit. The complete nine-log response is retained; this RPC method has no pagination. No returned log was marked removed.

The SafeL2 owner execution events contain exactly these operations:

| Safe nonce | Block | Operation |
| --- | --- | --- |
| 0 | 129299731 | CALL to the Safe: enable the allowance module |
| 1 | 129299751 | CALL to the allowance module: add the payout bot delegate |
| 2 | 129299765 | CALL to the allowance module: set its ETH allowance |

All three calls have zero ETH value and zero gas refund. Their transactions succeeded. The current Safe nonce is three. There are no owner operations with `operation = 1`, and no `SafeModuleTransaction` events in the scanned interval. The funding event records 1.013621107684009439 ETH received at block 129298845.

SafeL2 emits its owner and module execution events before executing the requested operation. Starting from the proven fresh initialization, the observed history contains no arbitrary delegatecall capable of planting a hidden module mapping entry. Canonical Safe configuration calls and external CALLs do not provide that storage-write path. This is meaningful history-based evidence; it does not rely on treating the reachable module list as the entire mapping.

Normal proxy forwarding to the canonical singleton uses DELEGATECALL internally. That expected proxy mechanism is distinct from an owner-requested arbitrary delegatecall. Reverted simulations do not retain storage changes.

## Limits and activation requirements

The evidence relies on the public RPC returning complete, correct receipts and logs and on the identified canonical contract behavior. The endpoint does not retain the requested predeployment state and does not expose `debug_traceTransaction`, `trace_transaction` or `trace_replayTransaction`. Blockscout's API returned an HTTP 403 challenge. No archival storage-diff replay or enumeration of all module mapping keys was performed.

A reachable-module-list check alone remains insufficient for an arbitrary Safe: malicious earlier delegatecalls could have written unlinked enabled entries. This Safe's creation and execution history provides the additional provenance described above.

The observation ends at the recorded block. Before activation, extend the scan through the actual locking transaction, verify its exact reviewed atomic batch and confirm the resulting singleton, guard, fallback handler, forwarding module and vault. Any new owner delegatecall, unexpected setup/configuration change, module execution or missing nonce requires separate examination. Do not treat this dated file as approval for a later migration.
