import { describe, expect, test } from "bun:test";
import { payoutTypedData } from "../tools/payout";
import { type Address, encodeAbiParameters, type Hex, keccak256, type PublicClient, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  forecastCommitment,
  type InputEvidence,
  type InputLogSnapshot,
  inputCommitment,
  inputEvidenceSchema,
  verifyInputEvidence,
  verifyInputEvidenceRpc,
} from "../tools/input-evidence";
import { inputLogRuntime } from "../tools/input-runtime";
import { settlementPolicyHash } from "../tools/settlement";

const signer = privateKeyToAccount(`0x${"01".repeat(32)}`);
const other = privateKeyToAccount(`0x${"02".repeat(32)}`);
const address = (value: number): Address => `0x${value.toString(16).padStart(40, "0")}`;
const hash = (value: number): Hex => `0x${value.toString(16).padStart(64, "0")}`;
const start = Date.parse("2026-12-07T00:00:00Z") / 1000;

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
  const message = {
    holder: signer.address.toLowerCase() as Address,
    week: domain.week,
    time: start + 1000,
    nonce: "1",
    lines: [{ outcome: 9, market: "Market nine", side: "Yes", probabilityBps: 7000 }],
  };
  const typed = payoutTypedData(message);
  const signature = await signer.signTypedData({
    ...typed,
    message: { ...typed.message, holder: message.holder },
  });
  const archive: InputEvidence = {
    ...domain,
    kind: "hyperodds-payout-input-evidence",
    fromBlock: "100",
    throughBlock: "300",
    throughBlockHash: hash(300),
    card: {
      ...domain,
      kind: "hyperodds-payout-card",
      rulesHash: hash(5),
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
    records: [
      { kind: "forecast", sequence: "1", message, signature, salt: hash(6) },
      {
        kind: "cutoffs",
        sequence: "2",
        record: {
          ...domain,
          kind: "hyperodds-payout-cutoffs",
          observedAt: start * 1000,
          updates: [{ outcome: 9, cutoff: start + 3600 + 500, open: false }],
        },
      },
    ],
  };
  return { archive, snapshot: snapshotOf(archive) };
}

function snapshotOf(archive: InputEvidence, times?: number[]): InputLogSnapshot {
  let head: Hex = zeroHash;
  const cardHash = inputCommitment(archive.card);
  const events: InputLogSnapshot["events"] = [
    {
      kind: "card",
      blockNumber: 100n,
      blockHash: hash(100),
      logIndex: 0,
      timestamp: start + 10,
      commitment: cardHash,
    },
  ];
  for (const [index, record] of archive.records.entries()) {
    const sequence = BigInt(index + 1);
    const timestamp = times?.[index] ?? start + 1000 + index * 100;
    const commitment =
      record.kind === "forecast" ? forecastCommitment(archive, record) : inputCommitment(record.record);
    head = keccak256(
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "uint64" },
          { type: "uint8" },
          { type: "bytes32" },
          { type: "uint256" },
        ],
        [head, sequence, record.kind === "forecast" ? 0 : 1, commitment, BigInt(timestamp)],
      ),
    );
    events.push({
      kind: record.kind,
      blockNumber: BigInt(101 + index),
      blockHash: hash(101 + index),
      logIndex: 0,
      timestamp,
      commitment,
      sequence,
      head,
    });
  }
  return {
    chainId: archive.chainId,
    inputLog: archive.inputLog,
    policyHash: archive.policyHash,
    publisher: address(4),
    firstWeek: BigInt(start),
    fromBlock: 100n,
    throughBlock: 300n,
    throughBlockHash: hash(300),
    throughTimestamp: start + 604800,
    cardHash,
    head,
    count: BigInt(archive.records.length),
    events,
  };
}

function rpc(
  snapshot: InputLogSnapshot,
  change: "none" | "reorg" | "unfinalized" | "code" | "eventHash" = "none",
) {
  let endReads = 0;
  const pinned: bigint[] = [];
  const client = {
    getChainId: async () => snapshot.chainId,
    getBlock: async (request: { blockTag?: string; blockNumber?: bigint }) => {
      if (request.blockTag === "finalized")
        return {
          number: change === "unfinalized" ? 299n : 400n,
          hash: hash(400),
          timestamp: BigInt(start + 604900),
        };
      if (request.blockNumber === 300n)
        return {
          number: 300n,
          hash: change === "reorg" && endReads++ > 0 ? hash(301) : hash(300),
          timestamp: BigInt(snapshot.throughTimestamp),
        };
      const event = snapshot.events.find((entry) => entry.blockNumber === request.blockNumber)!;
      return { number: event.blockNumber, hash: event.blockHash, timestamp: BigInt(event.timestamp) };
    },
    readContract: async (request: { blockNumber: bigint; functionName: string }) => {
      pinned.push(request.blockNumber);
      const values: Record<string, unknown> = {
        publisher: snapshot.publisher,
        policyHash: snapshot.policyHash,
        firstWeek: snapshot.firstWeek,
        chainId: BigInt(snapshot.chainId),
        rounds: [snapshot.cardHash, snapshot.head, snapshot.count],
      };
      return values[request.functionName];
    },
    getCode: async (request: { blockNumber: bigint }) => {
      pinned.push(request.blockNumber);
      return change === "code"
        ? "0x6000"
        : inputLogRuntime({ ...snapshot, chainId: BigInt(snapshot.chainId) });
    },
    getLogs: async () =>
      snapshot.events.map((event) => ({
        ...event,
        removed: false,
        blockHash: change === "eventHash" ? hash(999) : event.blockHash,
        eventName:
          event.kind === "card" ? "CardPublished" : event.kind === "forecast" ? "Accepted" : "CutoffsUpdated",
        args:
          event.kind === "card"
            ? { week: BigInt(start), cardHash: event.commitment }
            : {
                week: BigInt(start),
                sequence: event.sequence,
                commitment: event.commitment,
                head: event.head,
              },
      })),
  } as unknown as PublicClient;
  return { client, pinned };
}

describe("public reward input evidence", () => {
  test("accepts an explicitly committed empty card while rejecting a missing publication", async () => {
    const { archive } = await fixture();
    archive.card.markets = [];
    archive.records = [];
    const snapshot = snapshotOf(archive);
    const report = await verifyInputEvidence(archive, snapshot);
    expect(report.records).toBe(0);
    expect(report.commitments.head).toBe(zeroHash);
    expect(report.commitments.count).toBe("0");
    expect(report.marketAuthenticity).toBe("not_verified");
    expect(report.settlementAuthorized).toBe(false);
    snapshot.events = [];
    await expect(verifyInputEvidence(archive, snapshot)).rejects.toThrow("initial card");
  });

  test("verifies complete reveal and preserves forecasts accepted before a later cutoff change", async () => {
    const { archive, snapshot } = await fixture();
    const result = await verifyInputEvidence(archive, snapshot);
    expect(result.log).toBe("matches_snapshot");
    expect(result.records).toBe(2);
    expect(result.forecasts).toBe(1);
    expect(result.cutoffUpdates).toBe(1);
    expect(result.marketAuthenticity).toBe("not_verified");
    expect(result.arithmetic).toBe("not_verified");
    expect(result.settlementAuthorized).toBe(false);
  });

  test("rejects omitted and extra archive records", async () => {
    const { archive, snapshot } = await fixture();
    archive.records.pop();
    await expect(verifyInputEvidence(archive, snapshot)).rejects.toThrow("omits or adds");
  });

  test("rejects reordered or skipped sequence numbers", async () => {
    const { archive, snapshot } = await fixture();
    archive.records.reverse();
    await expect(verifyInputEvidence(archive, snapshot)).rejects.toThrow("sequence");
  });

  test("rejects forged record preimages and final rolling heads", async () => {
    const { archive, snapshot } = await fixture();
    archive.records[0] = { ...archive.records[0]!, salt: hash(7) } as InputEvidence["records"][number];
    await expect(verifyInputEvidence(archive, snapshot)).rejects.toThrow("preimage");
    const fresh = await fixture();
    fresh.snapshot.head = hash(8);
    await expect(verifyInputEvidence(fresh.archive, fresh.snapshot)).rejects.toThrow("final log head");
  });

  test("rejects another wallet's correctly encoded signature", async () => {
    const { archive } = await fixture();
    const record = archive.records[0]!;
    if (record.kind !== "forecast") throw new Error("fixture");
    const typed = payoutTypedData(record.message);
    record.signature = await other.signTypedData({
      ...typed,
      message: { ...typed.message, holder: record.message.holder },
    });
    await expect(verifyInputEvidence(archive, snapshotOf(archive))).rejects.toThrow("signature");
  });

  test("rejects duplicate nonce even with different salts and commitments", async () => {
    const { archive } = await fixture();
    const first = archive.records[0]!;
    if (first.kind !== "forecast") throw new Error("fixture");
    archive.records = [first, { ...first, sequence: "2", salt: hash(7) }];
    await expect(verifyInputEvidence(archive, snapshotOf(archive))).rejects.toThrow("nonce");
  });

  test("rejects acceptance outside the signed-time bounds", async () => {
    const { archive } = await fixture();
    await expect(
      verifyInputEvidence(archive, snapshotOf(archive, [start + 1601, start + 1700])),
    ).rejects.toThrow("signed time");
    await expect(
      verifyInputEvidence(archive, snapshotOf(archive, [start + 879, start + 1100])),
    ).rejects.toThrow("signed time");
  });

  test("rejects receipt after an earlier recorded close", async () => {
    const { archive } = await fixture();
    const forecast = archive.records[0]!;
    const cutoffs = archive.records[1]!;
    archive.records = [
      { ...cutoffs, sequence: "1" },
      { ...forecast, sequence: "2" },
    ];
    await expect(verifyInputEvidence(archive, snapshotOf(archive))).rejects.toThrow("effective close");
  });

  test("rejects reopening a closed market and cross-domain cutoff records", async () => {
    const { archive } = await fixture();
    const closed = archive.records[1]!;
    if (closed.kind !== "cutoffs") throw new Error("fixture");
    archive.records.push({
      kind: "cutoffs",
      sequence: "3",
      record: { ...closed.record, updates: [{ outcome: 9, cutoff: start + 172800, open: true }] },
    });
    await expect(verifyInputEvidence(archive, snapshotOf(archive))).rejects.toThrow("cannot reopen");
    archive.records.pop();
    closed.record.inputLog = address(99);
    await expect(verifyInputEvidence(archive, snapshotOf(archive))).rejects.toThrow("wrong domain");
  });

  test("cutoff observations cannot predate the card or a prior observation", async () => {
    const { archive } = await fixture();
    const update = archive.records[1]!;
    if (update.kind !== "cutoffs") throw new Error("fixture");
    update.record.observedAt = archive.card.preparedAt - 1;
    await expect(verifyInputEvidence(archive, snapshotOf(archive))).rejects.toThrow("moves backward");
    update.record.observedAt = archive.card.preparedAt + 100;
    archive.records.push({
      ...update,
      sequence: "3",
      record: { ...update.record, observedAt: archive.card.preparedAt + 99 },
    });
    await expect(verifyInputEvidence(archive, snapshotOf(archive))).rejects.toThrow("moves backward");
  });

  test("cutoff observations distinguish repeated states and cannot postdate inclusion", async () => {
    const { archive } = await fixture();
    const update = archive.records[1]!;
    if (update.kind !== "cutoffs") throw new Error("fixture");
    const original = inputCommitment(update.record);
    update.record.observedAt += 1;
    expect(inputCommitment(update.record)).not.toBe(original);
    update.record.observedAt = (start + 1101) * 1000;
    await expect(verifyInputEvidence(archive, snapshotOf(archive))).rejects.toThrow(
      "later than its log entry",
    );
  });

  test("rejects unclosed weeks and duplicate event positions", async () => {
    const { archive, snapshot } = await fixture();
    snapshot.throughTimestamp = start + 604799;
    await expect(verifyInputEvidence(archive, snapshot)).rejects.toThrow("not closed");
    snapshot.throughTimestamp++;
    snapshot.events[2]!.blockNumber = snapshot.events[1]!.blockNumber;
    await expect(verifyInputEvidence(archive, snapshot)).rejects.toThrow("log position");
  });

  test("rejects unknown archive fields and noncanonical nonce/signature encodings", async () => {
    const { archive } = await fixture();
    expect(inputEvidenceSchema.safeParse({ ...archive, operatorOverride: true }).success).toBe(false);
    const record = archive.records[0]!;
    if (record.kind !== "forecast") throw new Error("fixture");
    record.message.nonce = "01";
    expect(inputEvidenceSchema.safeParse(archive).success).toBe(false);
  });

  test("lead time ends at line close, one hour before market cutoff", async () => {
    const { archive } = await fixture();
    archive.card.markets[0]!.cutoff = start + 10 + archive.card.policy.cardMinLeadSeconds;
    await expect(verifyInputEvidence(archive, snapshotOf(archive))).rejects.toThrow("lead time");
  });

  test("fee wallet is excluded even when not listed in policy.excluded", async () => {
    const { archive } = await fixture();
    archive.card.policy.feeWallet = signer.address.toLowerCase() as Address;
    const policy = settlementPolicyHash(archive.card.policy);
    archive.policyHash = policy;
    archive.card.policyHash = policy;
    const update = archive.records[1]!;
    if (update.kind === "cutoffs") update.record.policyHash = policy;
    await expect(verifyInputEvidence(archive, snapshotOf(archive))).rejects.toThrow("excluded holder");
  });

  test("cutoff can rebound up to initial terms while the market remains open", async () => {
    const { archive } = await fixture();
    const forecast = archive.records[0]!;
    const update = archive.records[1]!;
    if (forecast.kind !== "forecast" || update.kind !== "cutoffs") throw new Error("fixture");
    update.record.updates[0]!.open = true;
    archive.records = [
      { ...update, sequence: "1" },
      {
        kind: "cutoffs",
        sequence: "2",
        record: { ...update.record, updates: [{ outcome: 9, cutoff: start + 172800, open: true }] },
      },
      { ...forecast, sequence: "3" },
    ];
    const report = await verifyInputEvidence(
      archive,
      snapshotOf(archive, [start + 200, start + 800, start + 1000]),
    );
    expect(report.forecasts).toBe(1);
  });

  test("RPC wrapper pins every state read and reports the known finalized release", async () => {
    const { archive, snapshot } = await fixture();
    const mock = rpc(snapshot);
    const report = await verifyInputEvidenceRpc(mock.client, archive);
    expect(mock.pinned).toEqual(Array(6).fill(300n));
    expect(report.log).toBe("matches_finalized_chain");
    expect(report.runtime).toBe("known_release");
    expect(report.settlementAuthorized).toBe(false);
  });

  for (const change of ["reorg", "unfinalized", "code", "eventHash"] as const)
    test(`RPC wrapper rejects ${change}`, async () => {
      const { archive, snapshot } = await fixture();
      await expect(verifyInputEvidenceRpc(rpc(snapshot, change).client, archive)).rejects.toThrow();
    });
});
