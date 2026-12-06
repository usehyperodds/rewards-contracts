import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { type Address, type Hex, type PublicClient, zeroAddress } from "viem";
import {
  type AssertionReview,
  type OptimisticRelayConfig,
  optimisticRelayRuntime,
} from "../tools/optimistic-review";
import {
  OptimisticRewardWatcher,
  type OptimisticWatchState,
  type OptimisticWatchStore,
} from "../tools/optimistic-watch";

const address = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const relay = address(1);
const assertionId = hash(2);
const statement = hash(3);
const bytes = new TextEncoder().encode("explicit local test archive");
const evidenceHash: Hex = `0x${createHash("sha256").update(bytes).digest("hex")}`;
const epoch = 1800000000;
const config: OptimisticRelayConfig = {
  oracle: "0x2abf1bd76655de80edb3086114315eec75af500c",
  currency: "0x4200000000000000000000000000000000000006",
  inputLog: address(5),
  router: "0x881e3a65b4d4a04dd529061dd0071cf975f58bcd",
  sourceChainId: 8453n,
  destinationSelector: 6180753054346818345n,
  destinationChainId: 4663n,
  destinationVerifier: address(6),
  vault: address(7),
  policyHash: hash(8),
  rulesHash: hash(9),
  rulesUri: "https://example.test/rules",
  liveness: 172800n,
  minimumBond: 100n,
  gasLimit: 200000,
};
let saved: OptimisticWatchState | null;
let store: OptimisticWatchStore;
let client: PublicClient;
let head: bigint;
let now: number;
let archive: Uint8Array | null;
let changedHash: boolean;
let unavailable: boolean;
let reviews: number;
let reviewResult: AssertionReview;
let scans: { from: bigint; to: bigint }[];
let settled: boolean;
let disputed: boolean;

beforeEach(() => {
  saved = null;
  head = 150n;
  now = (epoch + 300) * 1000;
  archive = bytes;
  changedHash = false;
  unavailable = false;
  reviews = 0;
  scans = [];
  settled = false;
  disputed = false;
  store = {
    load: async () => saved,
    save: async (state) => {
      saved = structuredClone(state);
    },
  };
  reviewResult = {
    version: 1,
    status: "review_required",
    safeToApprove: false,
    sourceAuthenticity: "not_verified",
    rulesDocument: "not_verified",
    relay,
    assertionId,
    expectedPolicyHash: config.policyHash,
    fromBlock: "101",
    limitations: [],
    checks: Object.fromEntries(
      [
        "archiveSchema",
        "chainSnapshot",
        "relayRuntime",
        "relayConfiguration",
        "proposalEvent",
        "archiveHash",
        "oracleAssertion",
        "oracleClaim",
        "settlement",
        "inputLog",
        "stableSnapshot",
      ].map((name) => [name, { status: "passed" }]),
    ) as AssertionReview["checks"],
  };
  client = {
    getChainId: async () => {
      if (unavailable) throw new Error("offline");
      return 8453;
    },
    getBlock: async (request: { blockTag?: string; blockNumber?: bigint }) => {
      const number = request.blockNumber ?? head;
      return {
        number,
        hash: changedHash && number === 150n ? hash(999) : hash(Number(number)),
        timestamp: BigInt(epoch) + number * 2n,
      };
    },
    getCode: async (request: { blockNumber: bigint }) =>
      request.blockNumber < 100n ? "0x" : optimisticRelayRuntime(config),
    getLogs: async (request: { fromBlock: bigint; toBlock: bigint }) => {
      scans.push({ from: request.fromBlock, to: request.toBlock });
      return request.fromBlock <= 101n && request.toBlock >= 101n
        ? [
            {
              blockNumber: 101n,
              blockHash: hash(101),
              logIndex: 0,
              removed: false,
              args: {
                assertionId,
                statement,
                asserter: address(10),
                bond: 100n,
                evidenceHash,
                evidenceUri: "https://untrusted.invalid/never-fetched",
              },
            },
          ]
        : [];
    },
    readContract: async (request: { functionName: string }) => {
      if (request.functionName in config) return config[request.functionName as keyof OptimisticRelayConfig];
      if (request.functionName === "proposals") return [statement, 1000n, settled, settled && !disputed];
      if (request.functionName === "getAssertion")
        return {
          asserter: address(10),
          assertionTime: BigInt(epoch + 202),
          expirationTime: BigInt(epoch + 202 + 172800),
          bond: 100n,
          currency: config.currency,
          disputer: disputed ? address(11) : zeroAddress,
          settled,
          settlementResolution: !disputed,
          escalationManagerSettings: { assertingCaller: relay },
        };
      throw new Error("Unexpected read.");
    },
  } as unknown as PublicClient;
});
function watcher(pagesPerPoll = 10) {
  return new OptimisticRewardWatcher({
    client,
    store,
    relay,
    policyHash: config.policyHash,
    fromBlock: 100n,
    now: () => now,
    pagesPerPoll,
    archive: async () => archive,
    review: async () => {
      reviews++;
      return structuredClone(reviewResult);
    },
  });
}

describe("read-only optimistic reward watcher", () => {
  test("covers finalized events, persists the checkpoint, and never turns arithmetic checks into source approval", async () => {
    const monitor = watcher();
    const first = await monitor.tick();
    expect(first.scanComplete).toBe(true);
    expect(first.cursor?.number).toBe("150");
    expect(first.assertions).toHaveLength(1);
    expect(first.sourceReview).toBe("manual_review_required");
    expect(first.safeToApprove).toBe(false);
    expect(first.alerts.map((alert) => alert.code)).toContain("source_review_required");
    await monitor.tick();
    expect(scans).toHaveLength(1);
    expect(reviews).toBe(1);
    expect(saved?.cursor?.hash).toBe(hash(150));
  });

  test("a restarted watcher rescans no completed range but rechecks local evidence", async () => {
    await watcher().tick();
    await watcher().tick();
    expect(scans).toHaveLength(1);
    expect(reviews).toBe(2);
  });

  test("missing and mismatched local archives are unavailable evidence, never automatic disputes", async () => {
    archive = null;
    const monitor = watcher();
    const missing = await monitor.tick();
    expect(missing.assertions[0]?.archive).toBe("missing");
    expect(missing.operational).toBe("degraded");
    expect(reviews).toBe(0);
    archive = new TextEncoder().encode("wrong local bytes");
    const mismatch = await monitor.tick();
    expect(mismatch.assertions[0]?.archive).toBe("hash_mismatch");
    expect(mismatch.alerts.some((alert) => alert.code === "committed_checks_failed")).toBe(false);
    expect(reviews).toBe(0);
  });

  test("failed checks on the committed archive produce an actionable alert with the exact deadline", async () => {
    reviewResult.status = "checks_failed";
    reviewResult.checks.settlement = {
      status: "failed",
      detail: "The supplied settlement arithmetic is inconsistent.",
    };
    now = (epoch + 202 + 172800 - 1800) * 1000;
    const state = await watcher().tick();
    expect(state.alerts.find((alert) => alert.code === "committed_checks_failed")).toMatchObject({
      severity: "critical",
      assertionId,
      expiresAt: String(epoch + 202 + 172800),
    });
    expect(state.alerts.find((alert) => alert.code === "deadline_near")?.severity).toBe("critical");
    expect(state.safeToApprove).toBe(false);
    archive = null;
    const retained = await watcher().tick();
    expect(retained.assertions[0]?.archive).toBe("missing");
    expect(retained.alerts.some((alert) => alert.code === "committed_checks_failed")).toBe(true);
  });

  test("RPC failures and changed finalized checkpoints never advance durable coverage", async () => {
    const monitor = watcher();
    await monitor.tick();
    const cursor = saved!.cursor;
    head = 170n;
    unavailable = true;
    const offline = await monitor.tick();
    expect(offline.cursor).toEqual(cursor);
    expect(offline.scanComplete).toBe(false);
    expect(offline.alerts[0]?.code).toBe("coverage_unavailable");
    unavailable = false;
    changedHash = true;
    const changed = await monitor.tick();
    expect(changed.cursor).toEqual(cursor);
    expect(changed.operational).toBe("degraded");
    expect(scans).toHaveLength(1);
  });

  for (const heights of [
    [140n, 160n],
    [140n, 145n, 160n],
  ]) {
    test(`retries a regressed finalized header and uses the fresh result after ${heights.length} reads`, async () => {
      const monitor = watcher();
      await monitor.tick();
      const read = client.getBlock;
      let reads = 0;
      client.getBlock = (async (request: { blockTag?: string; blockNumber?: bigint }) => {
        if (request.blockTag === "finalized") head = heights[reads++]!;
        return read(request as never);
      }) as typeof client.getBlock;
      const state = await monitor.tick();
      expect(reads).toBe(heights.length);
      expect(state.operational).toBe("ok");
      expect(state.scanComplete).toBe(true);
      expect(state.finalized?.number).toBe("160");
      expect(state.cursor?.number).toBe("160");
      expect(scans.at(-1)).toEqual({ from: 151n, to: 160n });
      expect(state.safeToApprove).toBe(false);
    });
  }

  test("persistent finalized regression stops after three reads and retains incomplete coverage", async () => {
    const monitor = watcher();
    await monitor.tick();
    const previous = structuredClone(saved!);
    const read = client.getBlock;
    let reads = 0;
    client.getBlock = (async (request: { blockTag?: string; blockNumber?: bigint }) => {
      if (request.blockTag === "finalized") head = [140n, 141n, 142n, 160n][reads++]!;
      return read(request as never);
    }) as typeof client.getBlock;
    const state = await monitor.tick();
    expect(reads).toBe(3);
    expect(state.operational).toBe("degraded");
    expect(state.scanComplete).toBe(false);
    expect(state.cursor).toEqual(previous.cursor);
    expect(state.finalized).toEqual(previous.finalized);
    expect(state.lastSuccessfulPollAt).toBe(previous.lastSuccessfulPollAt);
    expect(state.alerts.map((alert) => alert.code)).toContain("coverage_unavailable");
    expect(state.alerts.map((alert) => alert.code)).toContain("coverage_incomplete");
    expect(scans).toHaveLength(1);
  });

  test("a same-height checkpoint hash mismatch is never retried", async () => {
    const monitor = watcher();
    await monitor.tick();
    const previous = structuredClone(saved!);
    changedHash = true;
    const read = client.getBlock;
    let reads = 0;
    client.getBlock = (async (request: { blockTag?: string; blockNumber?: bigint }) => {
      if (request.blockTag === "finalized") reads++;
      return read(request as never);
    }) as typeof client.getBlock;
    const state = await monitor.tick();
    expect(reads).toBe(1);
    expect(state.operational).toBe("degraded");
    expect(state.scanComplete).toBe(false);
    expect(state.cursor).toEqual(previous.cursor);
    expect(scans).toHaveLength(1);
  });

  test("an RPC error during the bounded header retry stops without a further read", async () => {
    const monitor = watcher();
    await monitor.tick();
    const previous = structuredClone(saved!);
    const read = client.getBlock;
    let reads = 0;
    client.getBlock = (async (request: { blockTag?: string; blockNumber?: bigint }) => {
      if (request.blockTag === "finalized") {
        if (++reads === 2) throw new Error("Header RPC unavailable.");
        head = 140n;
      }
      return read(request as never);
    }) as typeof client.getBlock;
    const state = await monitor.tick();
    expect(reads).toBe(2);
    expect(state.operational).toBe("degraded");
    expect(state.cursor).toEqual(previous.cursor);
    expect(state.scanComplete).toBe(false);
    expect(scans).toHaveLength(1);
  });

  test("bounded scans report incomplete coverage until every page is checked", async () => {
    head = 4500n;
    now = (epoch + 9000) * 1000;
    const monitor = watcher(1);
    expect((await monitor.tick()).scanComplete).toBe(false);
    expect(saved?.cursor?.number).toBe("2099");
    expect((await monitor.tick()).scanComplete).toBe(false);
    const complete = await monitor.tick();
    expect(complete.scanComplete).toBe(true);
    expect(complete.cursor?.number).toBe("4500");
    expect(complete.assertions).toHaveLength(1);
  });

  test("settlement and disputes refresh from finalized oracle state even when the arithmetic review is cached", async () => {
    const monitor = watcher();
    await monitor.tick();
    disputed = true;
    settled = true;
    const state = await monitor.tick();
    expect(state.assertions[0]?.assertion).toMatchObject({
      disputedBy: address(11),
      settled: true,
      resolution: false,
      relayFinalized: true,
      relayAccepted: false,
    });
    expect(reviews).toBe(1);
    expect(state.alerts.some((alert) => alert.code === "deadline_near")).toBe(false);
  });
});
