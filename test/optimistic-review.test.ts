import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { payoutTypedData } from "../tools/payout";
import {
  type Address,
  encodeAbiParameters,
  type Hex,
  keccak256,
  type PublicClient,
  pad,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { forecastCommitment, type InputEvidence, inputCommitment } from "../tools/input-evidence";
import { inputLogRuntime } from "../tools/input-runtime";
import {
  assertionArchiveSchema,
  type OptimisticRelayConfig,
  optimisticRelayRuntime,
  parseAssertionArchive,
  reviewOptimisticAssertion,
  verifyAssertionBundle,
} from "../tools/optimistic-review";
import { type SettlementBundle, settlementPolicyHash } from "../tools/settlement";

const address = (value: number): Address => `0x${value.toString(16).padStart(40, "0")}`;
const hash = (value: number): Hex => `0x${value.toString(16).padStart(64, "0")}`;
const start = Date.parse("2026-12-07T00:00:00Z") / 1000;
const identifier = pad(toHex("ASSERT_TRUTH2"), { size: 32, dir: "right" });
const digest = (bytes: Uint8Array): Hex => `0x${createHash("sha256").update(bytes).digest("hex")}`;

async function fixture() {
  const policy = {
    method: "payout-v3" as const,
    token: address(1),
    feeWallet: address(2),
    builder: null,
    minHoldingUsd: "100",
    holderShareBps: 5000 as const,
    minimumQualifying: 3 as const,
    cardSize: 10,
    cardPerCategory: 3 as const,
    cardPerDay: 2,
    cardMinLeadSeconds: 86400,
    lineCloseSeconds: 3600 as const,
    priceWindowSeconds: 604800 as const,
    priceFallbackSeconds: 86400 as const,
    minimumPriceSwaps: 24 as const,
    tiersBps: [15000, 10000, 5000] as [number, number, number],
    capHoldingBps: 1000,
    streakStepBps: 1000,
    streakMaxBps: 15000,
    useSteps: [],
    excluded: [],
  };
  const domain = {
    version: 1 as const,
    chainId: 8453,
    inputLog: address(3),
    policyHash: settlementPolicyHash(policy),
    week: "2026-12-07",
  };
  const config: OptimisticRelayConfig = {
    oracle: "0x2abf1bd76655de80edb3086114315eec75af500c",
    currency: "0x4200000000000000000000000000000000000006",
    inputLog: domain.inputLog,
    router: "0x881e3a65b4d4a04dd529061dd0071cf975f58bcd",
    sourceChainId: 8453n,
    destinationSelector: 6180753054346818345n,
    destinationChainId: 4663n,
    destinationVerifier: address(10),
    vault: address(11),
    policyHash: domain.policyHash,
    rulesHash: hash(12),
    rulesUri: "https://example.invalid/rules",
    liveness: 172800n,
    minimumBond: 10n ** 18n,
    gasLimit: 200000,
  };
  const inputs: InputEvidence = {
    ...domain,
    kind: "hyperodds-payout-input-evidence",
    fromBlock: "100",
    throughBlock: "300",
    throughBlockHash: hash(300),
    card: {
      ...domain,
      kind: "hyperodds-payout-card",
      rulesHash: config.rulesHash,
      preparedAt: start * 1000,
      supplyWei: "1000000000000000000000000000",
      policy,
      publishedBlock: 90,
      price: {
        tokenEth: "0.01",
        ethUsd: "100",
        from: (start - 604800) * 1000,
        to: start * 1000,
        swaps: 30,
        window: "7d",
      },
      markets: [
        {
          outcome: 9,
          position: 1,
          market: "Market nine",
          side: "Yes",
          otherSide: "No",
          category: "crypto",
          cutoff: start + 172800,
          volume24h: 1000,
        },
      ],
      candidates: [],
    },
    records: [],
  };
  const holders: SettlementBundle["holders"] = [];
  for (let index = 1; index <= 3; index++) {
    const signer = privateKeyToAccount(hash(index));
    const holder = signer.address.toLowerCase() as Address;
    const probabilityBps = [9000, 5000, 1000][index - 1]!;
    const message = {
      holder,
      week: domain.week,
      time: start + 1000,
      nonce: "1",
      lines: [{ outcome: 9, market: "Market nine", side: "Yes", probabilityBps }],
    };
    const typed = payoutTypedData(message);
    const signature = await signer.signTypedData({ ...typed, message: { ...typed.message, holder } });
    inputs.records.push({
      kind: "forecast",
      sequence: String(index),
      message,
      signature,
      salt: hash(index + 20),
    });
    holders.push({
      holder,
      holdingWei: (100n * 10n ** 18n).toString(),
      lines: [{ outcome: 9, probabilityBps }],
      streakWeeks: 0,
      streakBps: 10000,
      volumeUsd: "0",
      useBps: 10000,
    });
  }
  const source = { uri: "https://example.invalid/source", sha256: hash(15) };
  const bundle: SettlementBundle = {
    version: 1,
    chainId: 4663,
    vault: config.vault,
    week: domain.week,
    policyHash: config.policyHash,
    policy,
    minHoldingWei: (100n * 10n ** 18n).toString(),
    price: { tokenEth: "0.01", ethUsd: "100" },
    funding: { creatorFeeEthWei: "2000", payoutEthWei: "1000", reserveEthWei: "0", poolEthWei: "1000" },
    blocks: { published: 90, lastClose: 200, through: 300 },
    card: [{ outcome: 9, closeBps: 5000, outcomeBps: 10000 }],
    holders,
    sources: {
      card: source,
      forecasts: source,
      holdings: source,
      results: source,
      prices: source,
      builderFills: source,
      fees: source,
      reserve: source,
    },
  };
  const archive = assertionArchiveSchema.parse({ version: 1, bundle, inputs });
  const computed = verifyAssertionBundle(archive, config, config.policyHash);
  let head: Hex = zeroHash;
  const inputEvents = [
    {
      eventName: "CardPublished",
      args: { week: BigInt(start), cardHash: inputCommitment(inputs.card) },
      blockNumber: 100n,
      blockHash: hash(100),
      logIndex: 0,
      removed: false,
    },
  ];
  for (const [index, record] of inputs.records.entries()) {
    if (record.kind !== "forecast") throw new Error("fixture");
    const commitment = forecastCommitment(inputs, record);
    const sequence = BigInt(index + 1);
    head = keccak256(
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "uint64" },
          { type: "uint8" },
          { type: "bytes32" },
          { type: "uint256" },
        ],
        [head, sequence, 0, commitment, BigInt(start + 1000 + index)],
      ),
    );
    inputEvents.push({
      eventName: "Accepted",
      args: { week: BigInt(start), sequence, commitment, head },
      blockNumber: BigInt(101 + index),
      blockHash: hash(101 + index),
      logIndex: 0,
      removed: false,
    } as unknown as (typeof inputEvents)[number]);
  }
  const relay = address(30);
  const assertionId = hash(31);
  const assertionTime = BigInt(start + 604800 + 21600 + 10);
  const oracle = {
    escalationManagerSettings: {
      arbitrateViaEscalationManager: false,
      discardOracle: false,
      validateDisputers: false,
      assertingCaller: relay,
      escalationManager: zeroAddress,
    },
    asserter: address(32),
    assertionTime,
    settled: false,
    currency: config.currency,
    expirationTime: assertionTime + config.liveness,
    settlementResolution: false,
    domainId: zeroHash as Hex,
    identifier,
    bond: config.minimumBond,
    callbackRecipient: zeroAddress as Address,
    disputer: zeroAddress as Address,
  };
  return {
    archive,
    config,
    computed,
    inputEvents,
    head,
    relay,
    assertionId,
    oracle,
    state: [computed.review.proposal.statement, BigInt(start), false, false] as [
      Hex,
      bigint,
      boolean,
      boolean,
    ],
    report: computed.report,
    claim: toHex("fixture canonical claim"),
    changes: {} as {
      chain?: number;
      code?: Hex;
      eventHash?: Hex;
      missingEvent?: boolean;
      duplicateEvent?: boolean;
      removed?: boolean;
      eventBlockHash?: Hex;
      oracleClaim?: Hex;
      reorg?: boolean;
      rpcError?: boolean;
      inputRpcError?: boolean;
      finalHead?: Hex;
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function rpc(f: Fixture, bytes: Uint8Array) {
  const reads: { functionName: string; blockNumber: bigint }[] = [];
  const ranges: { fromBlock: bigint; toBlock: bigint }[] = [];
  let endReads = 0;
  const event = {
    address: f.relay,
    eventName: "Proposed",
    blockNumber: 350n,
    blockHash: f.changes.eventBlockHash ?? hash(350),
    transactionHash: hash(351),
    logIndex: 4,
    removed: f.changes.removed ?? false,
    args: {
      assertionId: f.assertionId,
      statement: f.state[0],
      asserter: f.oracle.asserter,
      bond: f.oracle.bond,
      evidenceHash: f.changes.eventHash ?? digest(bytes),
      evidenceUri: "https://example.invalid/never-fetch",
    },
  };
  const client = {
    getChainId: async () => f.changes.chain ?? 8453,
    getBlock: async ({ blockNumber, blockTag }: { blockNumber?: bigint; blockTag?: string }) => {
      const number = blockTag === "finalized" ? 400n : blockNumber!;
      if (number === 400n) endReads++;
      const timestamp =
        number === 100n
          ? BigInt(start + 10)
          : number >= 101n && number <= 103n
            ? BigInt(start + 1000) + number - 101n
            : number === 300n
              ? BigInt(start + 604800)
              : number === 350n
                ? f.oracle.assertionTime
                : f.oracle.assertionTime + 100n;
      return {
        number,
        hash: f.changes.reorg && number === 400n && endReads > 1 ? hash(999) : hash(Number(number)),
        timestamp,
      };
    },
    getCode: async ({ address: target }: { address: Address }) =>
      target === f.relay
        ? (f.changes.code ?? optimisticRelayRuntime(f.config))
        : inputLogRuntime({
            publisher: address(4),
            policyHash: f.config.policyHash,
            firstWeek: BigInt(start),
            chainId: 8453n,
          }),
    readContract: async (request: { address: Address; functionName: string; blockNumber: bigint }) => {
      reads.push(request);
      if (f.changes.rpcError) throw new Error("RPC failed https://secret.invalid/private-token");
      const name = request.functionName;
      if (f.changes.inputRpcError && request.address === f.config.inputLog)
        throw new Error("Input RPC timed out https://secret.invalid/private-token");
      if (request.address === f.relay) {
        if (name in f.config) return f.config[name as keyof typeof f.config];
        if (name === "proposals") return f.state;
        if (name === "proposalReports") return f.report;
        if (name === "claim") return f.claim;
      }
      if (request.address === f.config.oracle) {
        if (name === "getAssertion") return f.oracle;
        if (name === "getMinimumBond") return 110000000000000000n;
      }
      if (name === "publisher") return address(4);
      if (name === "firstWeek") return BigInt(start);
      if (name === "policyHash") return f.config.policyHash;
      if (name === "chainId") return 8453n;
      if (name === "rounds")
        return [
          inputCommitment(f.archive.inputs.card),
          request.blockNumber === 400n ? (f.changes.finalHead ?? f.head) : f.head,
          3n,
        ];
      throw new Error(`Unexpected read ${name}`);
    },
    getLogs: async ({
      event: requested,
      fromBlock,
      toBlock,
    }: {
      event?: { name: string };
      fromBlock: bigint;
      toBlock: bigint;
    }) => {
      ranges.push({ fromBlock, toBlock });
      if (requested?.name === "Proposed")
        return f.changes.missingEvent ? [] : f.changes.duplicateEvent ? [event, event] : [event];
      if (requested?.name === "AssertionMade")
        return [
          {
            address: f.config.oracle,
            blockNumber: event.blockNumber,
            blockHash: event.blockHash,
            transactionHash: event.transactionHash,
            logIndex: 2,
            removed: false,
            args: {
              assertionId: f.assertionId,
              domainId: f.oracle.domainId,
              claim: f.changes.oracleClaim ?? f.claim,
              asserter: f.oracle.asserter,
              callbackRecipient: f.oracle.callbackRecipient,
              escalationManager: f.oracle.escalationManagerSettings.escalationManager,
              caller: f.relay,
              expirationTime: f.oracle.expirationTime,
              currency: f.oracle.currency,
              bond: f.oracle.bond,
              identifier: f.oracle.identifier,
            },
          },
        ];
      return f.inputEvents;
    },
  } as unknown as PublicClient;
  return { client, reads, ranges };
}

async function run(
  f: Fixture,
  bytes = Buffer.from(JSON.stringify(f.archive)),
  expectedPolicyHash = f.config.policyHash,
) {
  const mock = rpc(f, bytes);
  const result = await reviewOptimisticAssertion(
    mock.client,
    { relay: f.relay, assertionId: f.assertionId, expectedPolicyHash, fromBlock: 100n },
    bytes,
  );
  return { result, ...mock };
}

describe("read-only UMA assertion review", () => {
  test("checks a complete assertion without implying source authenticity or approval", async () => {
    const { result, reads, ranges } = await run(await fixture());
    expect(result.status).toBe("review_required");
    expect(Object.values(result.checks).every((check) => check.status === "passed")).toBe(true);
    expect(result.safeToApprove).toBe(false);
    expect(result.sourceAuthenticity).toBe("not_verified");
    expect(result.rulesDocument).toBe("not_verified");
    expect(result.assertion?.challengeAtCheckedBlock).toBe("open");
    expect(result.assertion?.resolution).toBeNull();
    expect(result.settlement?.totalWei).toBe("999");
    expect(result.inputLog?.log).toBe("matches_finalized_chain");
    expect(reads.every((read) => read.blockNumber === 300n || read.blockNumber === 400n)).toBe(true);
    expect(ranges.every((range) => range.fromBlock >= 100n && range.toBlock <= 400n)).toBe(true);
  });

  test("the exact file bytes must match the proposal hash", async () => {
    const f = await fixture();
    f.changes.eventHash = digest(Buffer.from(JSON.stringify(f.archive)));
    const { result } = await run(f, Buffer.from(`${JSON.stringify(f.archive)}\n`));
    expect(result.checks.archiveHash.status).toBe("failed");
    expect(result.checks.settlement.status).toBe("not_checked");
    expect(result.safeToApprove).toBe(false);
  });

  test("rejects malformed or oversized local archives before RPC reads", async () => {
    const f = await fixture();
    const { result, reads } = await run(
      f,
      Buffer.from(JSON.stringify({ ...f.archive, ownerOverride: true })),
    );
    expect(result.checks.archiveSchema.status).toBe("failed");
    expect(reads).toEqual([]);
    expect(() => parseAssertionArchive(new Uint8Array())).toThrow("nonempty");
    expect(() => parseAssertionArchive(new Uint8Array(64 * 1024 * 1024 + 1))).toThrow("64 MiB");
    expect(() => parseAssertionArchive(new Uint8Array([0xff]))).toThrow("UTF-8");
  });

  test("fails closed for another chain, counterfeit runtime or untrusted policy", async () => {
    const wrongChain = await fixture();
    wrongChain.changes.chain = 1;
    expect((await run(wrongChain)).result.checks.chainSnapshot.status).toBe("failed");
    const forged = await fixture();
    forged.changes.code = "0x60006000";
    expect((await run(forged)).result.checks.relayRuntime.status).toBe("failed");
    const policy = await fixture();
    expect((await run(policy, undefined, hash(99))).result.checks.relayConfiguration.status).toBe("failed");
  });

  test.each(["missingEvent", "duplicateEvent", "removed", "eventBlockHash"] as const)(
    "rejects %s proposal history",
    async (change) => {
      const f = await fixture();
      if (change === "eventBlockHash") f.changes.eventBlockHash = hash(999);
      else f.changes[change] = true;
      expect((await run(f)).result.checks.proposalEvent.status).toBe("failed");
    },
  );

  test.each(["escalation", "callback", "identifier", "duration", "currency", "domain"] as const)(
    "rejects unsafe oracle %s",
    async (change) => {
      const f = await fixture();
      if (change === "escalation") f.oracle.escalationManagerSettings.discardOracle = true;
      if (change === "callback") f.oracle.callbackRecipient = address(99);
      if (change === "identifier") f.oracle.identifier = zeroHash;
      if (change === "duration") f.oracle.expirationTime -= 1n;
      if (change === "currency") f.oracle.currency = address(99);
      if (change === "domain") f.oracle.domainId = hash(99);
      expect((await run(f)).result.checks.oracleAssertion.status).toBe("failed");
    },
  );

  test("reads the actual oracle claim and rejects a different evidence commitment", async () => {
    const f = await fixture();
    f.changes.oracleClaim = toHex("different claim");
    expect((await run(f)).result.checks.oracleClaim.status).toBe("failed");
  });

  test("rejects a stored report with different arithmetic", async () => {
    const f = await fixture();
    f.report = `${f.report.slice(0, -2)}ff` as Hex;
    expect((await run(f)).result.checks.settlement.status).toBe("failed");
    const arithmetic = await fixture();
    arithmetic.archive.bundle.funding.poolEthWei = "1001";
    expect((await run(arithmetic)).result.checks.settlement.status).toBe("failed");
  });

  test("rejects invalid receipt signatures even when arithmetic and archive hash match", async () => {
    const f = await fixture();
    const first = f.archive.inputs.records[0]!;
    const second = f.archive.inputs.records[1]!;
    if (first.kind !== "forecast" || second.kind !== "forecast") throw new Error("fixture");
    first.signature = second.signature;
    const { result } = await run(f);
    expect(result.checks.settlement.status).toBe("passed");
    expect(result.checks.inputLog.status).toBe("failed");
    expect(result.safeToApprove).toBe(false);
  });

  test("ties verified input commitments to the assertion snapshot and detects reorgs", async () => {
    const f = await fixture();
    f.changes.finalHead = hash(999);
    expect((await run(f)).result.checks.inputLog.status).toBe("failed");
    const reorg = await fixture();
    reorg.changes.reorg = true;
    expect((await run(reorg)).result.checks.stableSnapshot.status).toBe("failed");
  });

  test("reports settled false assertions without turning settlement into approval", async () => {
    const f = await fixture();
    f.oracle.settled = true;
    f.state[2] = true;
    f.oracle.disputer = address(98);
    const { result } = await run(f);
    expect(result.status).toBe("review_required");
    expect(result.assertion?.resolution).toBe(false);
    expect(result.assertion?.relayAccepted).toBe(false);
    expect(result.safeToApprove).toBe(false);
  });

  test("redacts transport errors and leaves dependent checks incomplete", async () => {
    const f = await fixture();
    f.changes.rpcError = true;
    const { result } = await run(f);
    expect(result.status).toBe("unavailable");
    expect(result.checks.relayRuntime.status).toBe("unavailable");
    expect(result.checks.settlement.status).toBe("not_checked");
    expect(JSON.stringify(result)).not.toContain("private-token");
  });

  test("an input RPC outage is unavailable rather than an invalid assertion", async () => {
    const f = await fixture();
    f.changes.inputRpcError = true;
    const { result } = await run(f);
    expect(result.status).toBe("unavailable");
    expect(result.checks.settlement.status).toBe("passed");
    expect(result.checks.inputLog.status).toBe("unavailable");
    expect(JSON.stringify(result)).not.toContain("private-token");
    expect(result.safeToApprove).toBe(false);
  });
});

describe("bundle and public input linkage", () => {
  test.each(["card", "price", "block", "holder", "line", "rules"] as const)(
    "rejects a detached %s",
    async (change) => {
      const f = await fixture();
      if (change === "card") f.archive.bundle.card = [];
      if (change === "price") f.archive.bundle.price.ethUsd = "101";
      if (change === "block") f.archive.bundle.blocks.published++;
      if (change === "holder") f.archive.bundle.holders.pop();
      if (change === "line") f.archive.bundle.holders[0]!.lines[0]!.probabilityBps++;
      if (change === "rules") f.archive.inputs.card.rulesHash = hash(999);
      expect(() => verifyAssertionBundle(f.archive, f.config, f.config.policyHash)).toThrow();
    },
  );

  test("uses signed time first and public sequence for equal-time replacements", async () => {
    const f = await fixture();
    const first = f.archive.inputs.records[0]!;
    if (first.kind !== "forecast") throw new Error("fixture");
    const replacement = structuredClone(first);
    replacement.sequence = "4";
    replacement.message.lines[0]!.probabilityBps = 8000;
    replacement.message.time--;
    f.archive.inputs.records.push(replacement);
    expect(() => verifyAssertionBundle(f.archive, f.config, f.config.policyHash)).not.toThrow();
    replacement.message.time++;
    expect(() => verifyAssertionBundle(f.archive, f.config, f.config.policyHash)).toThrow("latest signed");
    f.archive.bundle.holders.find((holder) => holder.holder === first.message.holder)!
      .lines[0]!.probabilityBps = 8000;
    expect(() => verifyAssertionBundle(f.archive, f.config, f.config.policyHash)).not.toThrow();
  });
});
