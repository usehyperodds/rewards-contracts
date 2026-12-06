# Activation review evidence

These observations and local-fork tests do not activate the Safe lock. The production Safe still controls its ETH under its existing owner permissions.

The legacy database snapshot contained no accepted reward lines or pending payout runs. This is a database observation, not cryptographic proof of historical inclusion. Current fee and reserve figures are pinned observations; recompute the final week boundary before settlement.

The rehearsal runs the exact proposed four-call migration against the deployed Safe and replacement contracts on a local Robinhood fork. Owner impersonation and approved hashes exist only in the local test; no mainnet owner signatures were produced.

The source is self-contained. Run from the rehearsal directory with Foundry, setting REWARDS_FORK_RPC to an archival Robinhood RPC and REWARDS_FORK_BLOCK to the report's rpcForkBlock. Public non-archival RPCs may prune the required historical state.

Live UMA-to-CCIP probe completion, production input operations and funded monitoring remain activation requirements. This evidence is not an independent security audit.
