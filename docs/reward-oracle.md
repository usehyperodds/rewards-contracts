# Managed reward settlement

Status: integration research and tested transport prototypes. No production CRE workflow, oracle adapter or rewards lock has been activated. The current Safe remains owner-controlled.

The user has requested a path that does not wait for CRE production access. The current alternative is [UMA optimistic settlement plus CCIP](optimistic-rewards.md), with an explicitly different trust model: undisputed claims are accepted automatically and active, funded challenge coverage is required. CRE access is not a dependency of that candidate.

The chosen requirement is to preserve payout-v3 and disclose independent oracle trust. A managed oracle can run the calculation and attest to its result without Hyperodds operating the signing keys. It does not make an operator-controlled input feed trustworthy.

## Proposed service

Chainlink CRE supports TypeScript workflows, HTTP requests, chain reads, deterministic computation and signed onchain reports through decentralized oracle networks. This is a fit for the weekly calculation, subject to input collection and production limits. See [consensus computing](https://docs.chain.link/cre/concepts/consensus-computing) and [service quotas](https://docs.chain.link/cre/service-quotas).

As checked on 2026-12-06, the public [CRE network list](https://docs.chain.link/cre/supported-networks) includes Base mainnet and Robinhood testnet, but does not list Robinhood mainnet. An authenticated `cre workflow supported-chains` check confirmed the same for the connected organization: Base mainnet uses production forwarder `0xF8344CFd5c43616a4366C34E3EEE75af79a74482`; only Robinhood testnet is listed. Direct Robinhood mainnet writes are not assumed.

An available alternative is CRE on Base followed by a CCIP message to Robinhood. The reward ETH remains in the Robinhood vault; the cross-chain message contains the settlement approval. A caller funds message fees separately. Official directories:

- [Base](https://docs.chain.link/ccip/directory/mainnet/chain/ethereum-mainnet-base-1): selector `15971525489660198786`, router `0x881e3A65B4d4a04dD529061dd0071cf975F58bCD`.
- [Robinhood](https://docs.chain.link/ccip/directory/mainnet/chain/robinhood-mainnet): selector `6180753054346818345`, router `0x06fC836cf9839B1cd891C440A0a45242DA6Ae1c9`.

Read-only RPC checks confirmed Base's router supported the destination at block `66608488`, with onramp `0xF75bf16b03aaE98677926F0987F195A2153996B9`. Robinhood's router listed Base offramp registrations at block `131016184`. These observations establish a messaging route, not a deployed Hyperodds workflow or a promise of future service availability.

## Binding the workflow

The Base receiver must pin the production Chainlink forwarder and exact workflow ID. Author or workflow name alone is insufficient because it would allow replacement code from the same operator. CRE's workflow ID incorporates its binary and configuration; publish both and reproduce the ID with [`cre workflow hash`](https://docs.chain.link/cre/reference/cli/workflow). Never accept the simulation MockForwarder in a production release.

CRE's production `onReport` metadata is 64 bytes, containing the workflow ID, name, owner and report ID. The receiver must authenticate the forwarder and workflow before interpreting the report. See [consumer contract security](https://docs.chain.link/cre/guides/workflow/using-evm-client/onchain-write/building-consumer-contracts).

The Robinhood receiver must pin the CCIP router, Base selector and exact Base sender. The report must bind Robinhood chain ID, vault, policy and the vault's full settlement statement. Anyone may relay an approved result; nobody may choose a new payout root or recipient. Duplicate delivery must not create another allocation.

The proposed contracts have no Hyperodds setter, withdrawal or upgrade authority. Chainlink's network configuration, contract administration and continued service remain external trust and availability dependencies. Workflow suspension, an unavailable API, an unserviceable fixed configuration or a failed CCIP lane can halt new settlements. Existing finalized claims must remain payable without oracle participation.

## Inputs that must be independently checked

1. Publish the card, deadlines, policy and exclusions before the forecast window. Anchor them in a public timestamped record.
2. Record timely forecast acceptance and replacement ordering in an independently observable append-only log. Preserve the existing privacy window with opaque commitments, revealing the signed content after close. User signatures authenticate content, not the database's arrival timestamp. An onchain commitment before the relevant deadline is one possible anchor. Historical database-only timestamps cannot be retroactively made trustless.
3. Reconstruct the complete holder set, balances after each ODDS transfer and the full streak windows from finalized chain history. End-of-week snapshots are insufficient.
4. Fetch Hyperliquid results, close prices and builder fills from the specified sources. Archive their exact bytes and acquisition evidence, and disclose reliance on those sources. A hash supplied by Hyperodds alone is insufficient.
5. Reconcile fee intervals, vault liabilities and rollover reserves. Recompute the published payout-v3 arithmetic, including current number semantics and rounding, without substituting new reward rules.
6. Publish the normalized input bundle, source evidence, policy, output root, per-holder proofs and execution report so another party can reproduce the result.

The current calculator handles item 5's arithmetic from supplied inputs and builds the commitments and proofs. It deliberately does not claim that items 1–4 have been authenticated. A CRE workflow that merely calls the existing Hyperodds payout API would not meet these requirements.

## CRE alongside UMA

The selected no-CRE route uses UMA as the fixed settlement authority and CCIP as transport. Later CRE automation can inspect the evidence, propose through the same relay or initiate funded UMA disputes. It does not become an alternative approval path for the vault. This requires a report consumer and challenger operations; it is a supported integration direction, not a deployed workflow. See [the combined design](optimistic-rewards.md#using-uma-and-chainlink-together).

## Activation requirements for the CRE-only alternative

CRE production deployment requires [organization approval](https://docs.chain.link/cre/guides/operations/deploy-access). The official CLI is authenticated, but reports deployment access is not enabled. The CLI has reported submission of an access request; this is not approval. Local development can continue while access is pending.

Before the irreversible Safe lock: obtain deployment access and enabled-chain configuration, finish independent input collection, publish the fixed workflow build and policy, deploy and verify the service adapters, exercise real provider delivery, rehearse the complete migration on a fork and review the contracts and workflow independently. Publish the final addresses and lock transaction before announcing that rewards are locked.
