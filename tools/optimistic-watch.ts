import { createHash } from "node:crypto";
import { type Address, type Hex, type PublicClient, zeroAddress } from "viem";
import { z } from "zod";
import { type CoverageDiagnostic, type CoverageTrace, traceCoverage } from "./optimistic-diagnostics";
import {
  type AssertionReview,
  ORACLE_ABI,
  optimisticRelayConfigSchema,
  optimisticRelayRuntime,
  PROPOSED,
  RELAY_ABI,
  reviewOptimisticAssertion,
} from "./optimistic-review";

const address = z
  .string()
  .regex(/^0x[0-9a-f]{40}$/)
  .transform((value) => value as Address);
const hash = z
  .string()
  .regex(/^0x[0-9a-f]{64}$/)
  .transform((value) => value as Hex);
const decimal = z.string().regex(/^(0|[1-9][0-9]*)$/);
const point = z.strictObject({ number: decimal, hash, timestamp: decimal });
const proposalSchema = z.strictObject({
  assertionId: hash,
  statement: hash,
  asserter: address,
  bondWei: decimal,
  evidenceHash: hash,
  evidenceUri: z.string().max(512),
  block: point,
  logIndex: z.number().int().nonnegative(),
  assertion: z
    .strictObject({
      expiresAt: decimal,
      disputedBy: address.nullable(),
      settled: z.boolean(),
      resolution: z.boolean().nullable(),
      relayFinalized: z.boolean(),
      relayAccepted: z.boolean(),
    })
    .nullable(),
  archive: z.enum(["missing", "unavailable", "hash_mismatch", "review_required", "checks_failed"]),
  archiveHashVerified: z.boolean(),
  review: z.unknown().nullable(),
});
const stateSchema = z.strictObject({
  version: z.literal(1),
  relay: address,
  policyHash: hash,
  fromBlock: decimal,
  cursor: point.nullable(),
  finalized: point.nullable(),
  checkedAt: z.number().int().nonnegative(),
  lastSuccessfulPollAt: z.number().int().nonnegative().nullable(),
  scanComplete: z.boolean(),
  operational: z.enum(["starting", "ok", "degraded"]),
  sourceReview: z.literal("manual_review_required"),
  safeToApprove: z.literal(false),
  assertions: z.array(proposalSchema),
  alerts: z.array(
    z.strictObject({
      severity: z.enum(["warning", "critical"]),
      code: z.string(),
      assertionId: hash.nullable(),
      message: z.string(),
      expiresAt: decimal.nullable(),
    }),
  ),
  error: z.string().nullable(),
});
export type OptimisticWatchState = z.infer<typeof stateSchema>;
type WatchedProposal = OptimisticWatchState["assertions"][number];

export interface OptimisticWatchStore {
  load(): Promise<unknown | null>;
  save(state: OptimisticWatchState): Promise<void>;
}

function requireState(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export class OptimisticRewardWatcher {
  private readonly now: () => number;
  private readonly reviewed = new Map<string, AssertionReview>();
  private running: Promise<OptimisticWatchState> | null = null;

  constructor(
    private readonly options: {
      client: PublicClient;
      store: OptimisticWatchStore;
      relay: Address;
      policyHash: Hex;
      fromBlock: bigint;
      archive(assertionId: Hex, evidence: { uri: string; sha256: Hex }): Promise<Uint8Array | null>;
      now?: () => number;
      pagesPerPoll?: number;
      review?: typeof reviewOptimisticAssertion;
      onCoverageFailure?: (diagnostic: CoverageDiagnostic) => void;
    },
  ) {
    address.parse(options.relay);
    hash.parse(options.policyHash);
    requireState(options.fromBlock > 0n, "The relay's exact deployment block is required.");
    requireState(options.relay !== zeroAddress, "The relay address is required.");
    this.now = options.now ?? Date.now;
  }

  private fresh(): OptimisticWatchState {
    return {
      version: 1,
      relay: this.options.relay,
      policyHash: this.options.policyHash,
      fromBlock: this.options.fromBlock.toString(),
      cursor: null,
      finalized: null,
      checkedAt: this.now(),
      lastSuccessfulPollAt: null,
      scanComplete: false,
      operational: "starting",
      sourceReview: "manual_review_required",
      safeToApprove: false,
      assertions: [],
      alerts: [],
      error: null,
    };
  }

  tick(): Promise<OptimisticWatchState> {
    this.running ??= this.poll().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async poll(): Promise<OptimisticWatchState> {
    const stored = await this.options.store.load();
    const previous = stored === null ? this.fresh() : stateSchema.parse(stored);
    requireState(
      previous.relay === this.options.relay &&
        previous.policyHash === this.options.policyHash &&
        previous.fromBlock === this.options.fromBlock.toString(),
      "The watcher checkpoint belongs to another configuration.",
    );
    const state = structuredClone(previous);
    state.checkedAt = this.now();
    state.alerts = [];
    state.error = null;
    const trace: CoverageTrace = { stage: "chain_checkpoint", observedFinalized: null };
    try {
      await this.scan(state, trace);
      this.alerts(state);
      state.lastSuccessfulPollAt = this.now();
    } catch (error) {
      previous.checkedAt = this.now();
      previous.operational = "degraded";
      previous.scanComplete = false;
      previous.error =
        "Finalized coverage could not be established. Check the RPC, exact deployment block, relay release and checkpoint; no approval is implied.";
      this.alerts(previous);
      previous.alerts.unshift({
        severity: "critical",
        code: "coverage_unavailable",
        assertionId: null,
        message: previous.error,
        expiresAt: null,
      });
      await this.options.store.save(previous);
      try {
        const checkpointChanged =
          !trace.rpc && error instanceof Error && error.message === "The saved finalized checkpoint changed.";
        let reason: CoverageDiagnostic["reason"] = "validation_failed";
        if (trace.rpc) reason = "rpc_error";
        else if (checkpointChanged)
          reason =
            previous.cursor &&
            trace.observedFinalized &&
            BigInt(previous.cursor.number) > BigInt(trace.observedFinalized)
              ? "finalized_regressed"
              : "checkpoint_hash_changed";
        this.options.onCoverageFailure?.({
          ...trace,
          chain: "base",
          savedCursor: previous.cursor?.number ?? null,
          reason,
        });
      } catch {
        // A diagnostic sink must not replace the persisted coverage failure.
        return previous;
      }
      return previous;
    }
    await this.options.store.save(state);
    return state;
  }

  private async scan(
    state: OptimisticWatchState,
    trace: CoverageTrace = { stage: "chain_checkpoint", observedFinalized: null },
  ) {
    const client = traceCoverage(this.options.client, trace);
    const [chainId, firstFinalized] = await Promise.all([
      client.getChainId(),
      client.getBlock({ blockTag: "finalized" }),
    ]);
    let finalized = firstFinalized;
    trace.observedFinalized = finalized.number.toString();
    for (
      let reads = 1;
      reads < 3 && chainId === 8453 && state.cursor && finalized.number < BigInt(state.cursor.number);
      reads++
    ) {
      trace.stage = "saved_checkpoint";
      await new Promise((resolve) => setTimeout(resolve, 200));
      finalized = await client.getBlock({ blockTag: "finalized" });
      trace.observedFinalized = finalized.number.toString();
    }
    requireState(
      chainId === 8453 && finalized.number >= this.options.fromBlock,
      "Base finalized coverage is unavailable.",
    );
    state.finalized = {
      number: finalized.number.toString(),
      hash: finalized.hash,
      timestamp: finalized.timestamp.toString(),
    };
    if (state.cursor) {
      trace.stage = "saved_checkpoint";
      requireState(
        BigInt(state.cursor.number) <= finalized.number &&
          (await client.getBlock({ blockNumber: BigInt(state.cursor.number) })).hash === state.cursor.hash,
        "The saved finalized checkpoint changed.",
      );
    } else {
      trace.stage = "deployment_boundary";
      const before = await client.getCode({
        address: this.options.relay,
        blockNumber: this.options.fromBlock - 1n,
      });
      requireState(before === undefined || before === "0x", "The start block is later than deployment.");
    }
    trace.stage = "relay_config";
    const names = Object.keys(optimisticRelayConfigSchema.shape);
    const values = await Promise.all(
      names.map((functionName) =>
        client.readContract({
          address: this.options.relay,
          abi: RELAY_ABI,
          functionName,
          blockNumber: finalized.number,
        }),
      ),
    );
    const config = optimisticRelayConfigSchema.parse(
      Object.fromEntries(names.map((name, i) => [name, values[i]])),
    );
    const runtime = optimisticRelayRuntime(config);
    trace.stage = "relay_runtime";
    const [current, initial] = await Promise.all([
      client.getCode({ address: this.options.relay, blockNumber: finalized.number }),
      client.getCode({ address: this.options.relay, blockNumber: this.options.fromBlock }),
    ]);
    requireState(
      current === runtime &&
        initial === runtime &&
        config.sourceChainId === 8453n &&
        config.destinationChainId === 4663n &&
        config.destinationSelector === 6180753054346818345n &&
        config.oracle === "0x2abf1bd76655de80edb3086114315eec75af500c" &&
        config.currency === "0x4200000000000000000000000000000000000006" &&
        config.router === "0x881e3a65b4d4a04dd529061dd0071cf975f58bcd" &&
        config.liveness === 172800n &&
        config.policyHash === this.options.policyHash,
      "The relay is not the expected immutable Base UMA release.",
    );
    let next = state.cursor ? BigInt(state.cursor.number) + 1n : this.options.fromBlock;
    const pages = this.options.pagesPerPoll ?? 10;
    requireState(Number.isInteger(pages) && pages > 0 && pages <= 100, "Invalid scan page budget.");
    for (let page = 0; page < pages && next <= finalized.number; page++) {
      const to = next + 1999n < finalized.number ? next + 1999n : finalized.number;
      trace.stage = "proposal_range";
      const events = await client.getLogs({
        address: this.options.relay,
        event: PROPOSED,
        fromBlock: next,
        toBlock: to,
        strict: true,
      });
      for (const event of events) {
        trace.stage = "proposal_event";
        const block = await client.getBlock({ blockNumber: event.blockNumber });
        requireState(
          !event.removed &&
            event.blockNumber >= next &&
            event.blockNumber <= to &&
            event.blockHash === block.hash,
          "A proposal is not canonical.",
        );
        requireState(
          !state.assertions.some((item) => item.assertionId === event.args.assertionId),
          "Repeated assertion event.",
        );
        state.assertions.push(
          proposalSchema.parse({
            assertionId: event.args.assertionId,
            statement: event.args.statement,
            asserter: event.args.asserter.toLowerCase(),
            bondWei: event.args.bond.toString(),
            evidenceHash: event.args.evidenceHash,
            evidenceUri: event.args.evidenceUri,
            block: {
              number: event.blockNumber.toString(),
              hash: block.hash,
              timestamp: block.timestamp.toString(),
            },
            logIndex: event.logIndex,
            assertion: null,
            archive: "missing",
            archiveHashVerified: false,
            review: null,
          }),
        );
      }
      trace.stage = "cursor_checkpoint";
      const block = await client.getBlock({ blockNumber: to });
      state.cursor = { number: to.toString(), hash: block.hash, timestamp: block.timestamp.toString() };
      next = to + 1n;
    }
    state.scanComplete = state.cursor?.number === finalized.number.toString();
    for (const proposal of state.assertions) {
      trace.stage = "assertion_state";
      const [assertion, relay] = await Promise.all([
        client.readContract({
          address: config.oracle,
          abi: ORACLE_ABI,
          functionName: "getAssertion",
          args: [proposal.assertionId],
          blockNumber: finalized.number,
        }),
        client.readContract({
          address: this.options.relay,
          abi: RELAY_ABI,
          functionName: "proposals",
          args: [proposal.assertionId],
          blockNumber: finalized.number,
        }),
      ]);
      const relayState = z.tuple([hash, z.bigint(), z.boolean(), z.boolean()]).parse(relay);
      requireState(
        relayState[0] === proposal.statement &&
          assertion.asserter.toLowerCase() === proposal.asserter &&
          assertion.assertionTime.toString() === proposal.block.timestamp &&
          assertion.expirationTime - assertion.assertionTime === config.liveness &&
          assertion.bond.toString() === proposal.bondWei &&
          assertion.currency.toLowerCase() === config.currency &&
          assertion.escalationManagerSettings.assertingCaller.toLowerCase() === this.options.relay,
        "The proposal's oracle state differs.",
      );
      proposal.assertion = {
        expiresAt: assertion.expirationTime.toString(),
        disputedBy: assertion.disputer === zeroAddress ? null : (assertion.disputer.toLowerCase() as Address),
        settled: assertion.settled,
        resolution: assertion.settled ? assertion.settlementResolution : null,
        relayFinalized: relayState[2],
        relayAccepted: relayState[3],
      };
      await this.review(proposal);
    }
    trace.stage = "snapshot_recheck";
    requireState(
      (await client.getBlock({ blockNumber: finalized.number })).hash === finalized.hash,
      "The finalized snapshot changed during the poll.",
    );
    const age = Math.floor(this.now() / 1000) - Number(finalized.timestamp);
    state.operational =
      state.scanComplete &&
      age >= -120 &&
      age <= 3600 &&
      state.assertions.every((item) => item.archive === "review_required" || item.archive === "checks_failed")
        ? "ok"
        : "degraded";
  }

  private async review(proposal: WatchedProposal) {
    let bytes: Uint8Array | null;
    try {
      bytes = await this.options.archive(proposal.assertionId, {
        uri: proposal.evidenceUri,
        sha256: proposal.evidenceHash,
      });
    } catch {
      proposal.archive = "unavailable";
      return;
    }
    if (!bytes) {
      proposal.archive = "missing";
      return;
    }
    const digest = `0x${createHash("sha256").update(bytes).digest("hex")}`;
    if (digest !== proposal.evidenceHash) {
      proposal.archive = "hash_mismatch";
      return;
    }
    proposal.archiveHashVerified = true;
    const key = `${proposal.assertionId}:${digest}`;
    let review = this.reviewed.get(key);
    if (!review) {
      review = await (this.options.review ?? reviewOptimisticAssertion)(
        this.options.client,
        {
          relay: this.options.relay,
          assertionId: proposal.assertionId,
          expectedPolicyHash: this.options.policyHash,
          fromBlock: BigInt(proposal.block.number),
        },
        bytes,
      );
      if (review.status !== "unavailable") this.reviewed.set(key, review);
    }
    proposal.review = review;
    proposal.archive =
      review.status === "checks_failed"
        ? "checks_failed"
        : review.status === "review_required"
          ? "review_required"
          : "unavailable";
  }

  private alerts(state: OptimisticWatchState) {
    state.alerts = [];
    if (!state.scanComplete)
      state.alerts.push({
        severity: "critical",
        code: "coverage_incomplete",
        assertionId: null,
        message: "The configured deployment-to-finalized event range is not fully covered.",
        expiresAt: null,
      });
    if (state.finalized && Math.floor(this.now() / 1000) - Number(state.finalized.timestamp) > 3600)
      state.alerts.push({
        severity: "critical",
        code: "finality_stale",
        assertionId: null,
        message:
          "The finalized head is more than one hour behind the local clock; deadlines may be nearer than this snapshot shows.",
        expiresAt: null,
      });
    for (const item of state.assertions) {
      const assertion = item.assertion;
      const expiresAt = assertion?.expiresAt ?? null;
      const report = item.review as AssertionReview | null;
      const failed = item.archiveHashVerified && report?.status === "checks_failed";
      const remaining = expiresAt ? BigInt(expiresAt) - BigInt(Math.floor(this.now() / 1000)) : null;
      const open = assertion && !assertion.settled && !assertion.disputedBy;
      const add = (code: string, message: string, critical = false) =>
        state.alerts.push({
          severity: critical ? ("critical" as const) : ("warning" as const),
          code,
          assertionId: item.assertionId,
          message,
          expiresAt,
        });
      if (failed)
        add(
          "committed_checks_failed",
          "Checks failed on the exact committed archive. Review the failed checks and dispute promptly if warranted; this watcher cannot send a dispute.",
          true,
        );
      else if (item.archive !== "review_required")
        add(
          "evidence_unavailable",
          "The exact committed local archive is missing, mismatched or could not be verified. Obtain it and review the claim before the deadline.",
          !!open && remaining !== null && remaining <= 21600n,
        );
      else
        add(
          "source_review_required",
          "Receipt and arithmetic checks do not authenticate external evidence. Independent source review remains required.",
        );
      if (open && remaining !== null && remaining <= 0n)
        add(
          "deadline_elapsed",
          "The local clock has passed the challenge deadline; inspect current UMA state immediately. No successful challenge is implied.",
          true,
        );
      else if (open && remaining !== null && remaining <= 21600n)
        add(
          "deadline_near",
          "Fewer than six hours remain by the local clock. The exact deadline is included; act before it, accounting for transaction inclusion time.",
          remaining <= 3600n,
        );
    }
  }
}
