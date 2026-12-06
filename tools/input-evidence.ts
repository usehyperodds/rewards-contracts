import { canonicalSignature, FORECAST_TIME_FUTURE_S, FORECAST_TIME_PAST_S } from "./signatures";
import { payoutTypedData, weekStartMs } from "./payout";
import {
  type Address,
  encodeAbiParameters,
  type Hex,
  hashTypedData,
  keccak256,
  type PublicClient,
  parseAbi,
  recoverTypedDataAddress,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { z } from "zod";
import { INPUT_LOG_ABI, inputLogRuntime } from "./input-runtime";
import { canonicalSettlementJson, settlementPolicyHash, settlementPolicySchema } from "./settlement";

const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const decimal = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .max(20)
  .refine((value) => BigInt(value) < 2n ** 64n);
const address = z
  .string()
  .regex(/^0x[0-9a-f]{40}$/)
  .refine((value) => value !== zeroAddress)
  .transform((value) => value as Address);
const hash = z
  .string()
  .regex(/^0x[0-9a-f]{64}$/)
  .transform((value) => value as Hex);
const commitment = hash.refine((value) => value !== zeroHash);
const week = z.string().refine((value) => weekStartMs(value) !== null);
const text = z.string().min(1).max(400);
const outcome = integer.max(0xffffffff);
const numberText = z
  .string()
  .max(64)
  .refine((value) => Number.isFinite(Number(value)) && Number(value) > 0 && String(Number(value)) === value);
const domain = {
  version: z.literal(1),
  chainId: integer.min(1),
  inputLog: address,
  policyHash: commitment,
  week,
};
const market = {
  outcome,
  market: text,
  side: text,
  otherSide: text,
  category: text,
  volume24h: z.number().finite().min(0),
};

export const initialCardSchema = z.strictObject({
  ...domain,
  kind: z.literal("hyperodds-payout-card"),
  rulesHash: commitment,
  preparedAt: integer,
  supplyWei: z
    .string()
    .regex(/^(0|[1-9][0-9]*)$/)
    .max(78)
    .refine((value) => BigInt(value) < 2n ** 256n),
  policy: settlementPolicySchema,
  publishedBlock: integer,
  price: z.strictObject({
    tokenEth: numberText,
    ethUsd: numberText,
    from: integer,
    to: integer,
    swaps: integer,
    window: z.enum(["7d", "24h"]),
  }),
  markets: z.array(z.strictObject({ ...market, position: integer.min(1), cutoff: integer })).max(50),
  candidates: z
    .array(z.strictObject({ ...market, cutoff: integer.nullable(), refusal: z.string().max(200).nullable() }))
    .max(100_000),
});

export const cutoffRecordSchema = z.strictObject({
  ...domain,
  kind: z.literal("hyperodds-payout-cutoffs"),
  observedAt: integer,
  updates: z
    .array(z.strictObject({ outcome, cutoff: integer, open: z.boolean() }))
    .min(1)
    .max(50),
});

const messageSchema = z.strictObject({
  holder: address,
  week,
  lines: z
    .array(z.strictObject({ outcome, market: text, side: text, probabilityBps: integer.min(100).max(9900) }))
    .min(1)
    .max(50),
  time: integer,
  nonce: decimal,
});
export const forecastSchema = z.strictObject({
  kind: z.literal("forecast"),
  sequence: decimal,
  message: messageSchema,
  signature: z
    .string()
    .regex(/^0x[0-9a-f]{130}$/)
    .refine((value) => canonicalSignature(value) === value)
    .transform((value) => value as Hex),
  salt: commitment,
});
export const inputEvidenceSchema = z.strictObject({
  ...domain,
  kind: z.literal("hyperodds-payout-input-evidence"),
  fromBlock: decimal,
  throughBlock: decimal,
  throughBlockHash: commitment,
  card: initialCardSchema,
  records: z
    .array(
      z.discriminatedUnion("kind", [
        forecastSchema,
        z.strictObject({ kind: z.literal("cutoffs"), sequence: decimal, record: cutoffRecordSchema }),
      ]),
    )
    .max(100_000),
});

export type InitialCard = z.infer<typeof initialCardSchema>;
export type CutoffRecord = z.infer<typeof cutoffRecordSchema>;
export type InputEvidence = z.infer<typeof inputEvidenceSchema>;
type ForecastRecord = z.infer<typeof forecastSchema>;
type InputDomain = Pick<InputEvidence, "chainId" | "inputLog" | "policyHash">;

const RECEIPT_TYPEHASH = keccak256(
  toHex(
    "RewardReceipt(uint256 chainId,address inputLog,bytes32 policyHash,bytes32 signedBatchDigest,bytes32 signatureHash,bytes32 salt)",
  ),
);

export function inputCommitment(value: InitialCard | CutoffRecord): Hex {
  const parsed =
    value.kind === "hyperodds-payout-card" ? initialCardSchema.parse(value) : cutoffRecordSchema.parse(value);
  return keccak256(toHex(canonicalSettlementJson(parsed)));
}

export function forecastCommitment(domain: InputDomain, value: ForecastRecord): Hex {
  const record = forecastSchema.parse(value);
  const typed = payoutTypedData(record.message);
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
      ],
      [
        RECEIPT_TYPEHASH,
        BigInt(domain.chainId),
        domain.inputLog,
        domain.policyHash,
        hashTypedData({ ...typed, message: { ...typed.message, holder: record.message.holder } }),
        keccak256(record.signature),
        record.salt,
      ],
    ),
  );
}

export interface InputLogEvent {
  kind: "card" | "forecast" | "cutoffs";
  blockNumber: bigint;
  blockHash: Hex;
  logIndex: number;
  timestamp: number;
  commitment: Hex;
  sequence?: bigint;
  head?: Hex;
}

export interface InputLogSnapshot {
  chainId: number;
  inputLog: Address;
  policyHash: Hex;
  publisher: Address;
  firstWeek: bigint;
  fromBlock: bigint;
  throughBlock: bigint;
  throughBlockHash: Hex;
  throughTimestamp: number;
  cardHash: Hex;
  head: Hex;
  count: bigint;
  events: InputLogEvent[];
}

export class InputEvidenceError extends Error {}

function requireMatch(condition: boolean, message: string): asserts condition {
  if (!condition) throw new InputEvidenceError(message);
}

function sameDomain(value: InitialCard | CutoffRecord, archive: InputEvidence) {
  requireMatch(
    value.chainId === archive.chainId &&
      value.inputLog === archive.inputLog &&
      value.policyHash === archive.policyHash &&
      value.week === archive.week,
    "A revealed record has the wrong domain.",
  );
}

export async function verifyInputEvidence(input: unknown, snapshot: InputLogSnapshot) {
  const archive = inputEvidenceSchema.parse(input);
  const start = (weekStartMs(archive.week) as number) / 1000;
  requireMatch(
    snapshot.chainId === archive.chainId &&
      snapshot.inputLog === archive.inputLog &&
      snapshot.policyHash === archive.policyHash,
    "The log snapshot has the wrong domain.",
  );
  requireMatch(
    snapshot.fromBlock === BigInt(archive.fromBlock) &&
      snapshot.throughBlock === BigInt(archive.throughBlock) &&
      snapshot.throughBlockHash === archive.throughBlockHash &&
      snapshot.fromBlock <= snapshot.throughBlock,
    "The pinned block range differs.",
  );
  requireMatch(
    snapshot.throughTimestamp >= start + 604800 && BigInt(start) >= snapshot.firstWeek,
    "The input week is not closed or precedes the log.",
  );
  sameDomain(archive.card, archive);
  requireMatch(
    settlementPolicyHash(archive.card.policy) === archive.policyHash,
    "The initial policy hash differs.",
  );
  requireMatch(inputCommitment(archive.card) === snapshot.cardHash, "The initial card preimage differs.");
  requireMatch(BigInt(archive.records.length) === snapshot.count, "The archive omits or adds log records.");
  const events = [...snapshot.events].sort((a, b) =>
    a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : a.logIndex - b.logIndex,
  );
  requireMatch(
    events.length === archive.records.length + 1 && events[0]?.kind === "card",
    "The log must contain exactly one initial card and every record.",
  );
  const publication = events[0]!;
  requireMatch(
    publication.commitment === snapshot.cardHash &&
      Math.floor(archive.card.preparedAt / 1000) <= publication.timestamp,
    "The card publication differs or predates its preparation.",
  );
  const positions = new Set<number>();
  const markets = new Map<
    number,
    { market: InitialCard["markets"][number]; cutoff: number; open: boolean }
  >();
  requireMatch(
    archive.card.markets.length <= archive.card.policy.cardSize,
    "The card exceeds its policy size.",
  );
  for (const entry of archive.card.markets) {
    requireMatch(
      !markets.has(entry.outcome) && !positions.has(entry.position),
      "Duplicate initial market or position.",
    );
    requireMatch(
      entry.cutoff - archive.card.policy.lineCloseSeconds - publication.timestamp >=
        archive.card.policy.cardMinLeadSeconds,
      "The initial card violates publication lead time.",
    );
    positions.add(entry.position);
    markets.set(entry.outcome, { market: entry, cutoff: entry.cutoff, open: true });
  }
  let head: Hex = zeroHash;
  let forecasts = 0;
  let observedAt = archive.card.preparedAt;
  const nonces = new Set<string>();
  const commitments = new Set<Hex>();
  const locations = new Set<string>();
  let timestamp = start;
  for (const event of events) {
    const location = `${event.blockNumber}:${event.logIndex}`;
    requireMatch(
      event.blockNumber >= snapshot.fromBlock &&
        event.blockNumber <= snapshot.throughBlock &&
        Number.isSafeInteger(event.timestamp) &&
        event.timestamp >= timestamp &&
        event.timestamp >= start &&
        event.timestamp < start + 604800 &&
        !locations.has(location),
      "Invalid or repeated log position/time.",
    );
    locations.add(location);
    timestamp = event.timestamp;
  }
  for (const [index, record] of archive.records.entries()) {
    const event = events[index + 1]!;
    const sequence = BigInt(index + 1);
    requireMatch(
      BigInt(record.sequence) === sequence && event.sequence === sequence && event.kind === record.kind,
      "The record sequence or kind differs.",
    );
    let expected: Hex;
    if (record.kind === "cutoffs") {
      sameDomain(record.record, archive);
      requireMatch(
        record.record.observedAt >= observedAt &&
          Math.floor(record.record.observedAt / 1000) <= event.timestamp,
        "A cutoff observation moves backward or is later than its log entry.",
      );
      observedAt = record.record.observedAt;
      expected = inputCommitment(record.record);
      const outcomes = new Set<number>();
      for (const update of record.record.updates) {
        const state = markets.get(update.outcome);
        requireMatch(
          !!state && !outcomes.has(update.outcome),
          "A cutoff update has an unknown or duplicate market.",
        );
        requireMatch(state.open || !update.open, "A closed market cannot reopen.");
        outcomes.add(update.outcome);
        state.cutoff = Math.min(state.market.cutoff, update.cutoff);
        state.open = update.open;
      }
    } else {
      requireMatch(record.message.week === archive.week, "A forecast belongs to another week.");
      requireMatch(
        record.message.time >= event.timestamp - FORECAST_TIME_PAST_S &&
          record.message.time <= event.timestamp + FORECAST_TIME_FUTURE_S,
        "The signed time is outside the acceptance window.",
      );
      const nonce = `${record.message.holder}:${BigInt(record.message.nonce)}`;
      requireMatch(!nonces.has(nonce), "A holder nonce is repeated.");
      requireMatch(
        record.message.holder !== archive.card.policy.feeWallet &&
          !archive.card.policy.excluded.includes(record.message.holder),
        "An excluded holder has a receipt.",
      );
      nonces.add(nonce);
      const outcomes = new Set<number>();
      for (const line of record.message.lines) {
        const state = markets.get(line.outcome);
        requireMatch(
          !!state &&
            !outcomes.has(line.outcome) &&
            state.market.market === line.market &&
            state.market.side === line.side,
          "A signed line differs from its initial card market.",
        );
        requireMatch(
          state.open && event.timestamp < state.cutoff - archive.card.policy.lineCloseSeconds,
          "A forecast was accepted after its effective close.",
        );
        outcomes.add(line.outcome);
      }
      const typed = payoutTypedData(record.message);
      const recovered = await recoverTypedDataAddress({
        ...typed,
        message: { ...typed.message, holder: record.message.holder },
        signature: record.signature,
      });
      requireMatch(
        recovered.toLowerCase() === record.message.holder,
        "A forecast signature does not match its holder.",
      );
      expected = forecastCommitment(archive, record);
      forecasts++;
    }
    requireMatch(
      expected === event.commitment && !commitments.has(expected),
      "A record preimage differs or repeats a commitment.",
    );
    commitments.add(expected);
    head = keccak256(
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "uint64" },
          { type: "uint8" },
          { type: "bytes32" },
          { type: "uint256" },
        ],
        [head, sequence, record.kind === "forecast" ? 0 : 1, expected, BigInt(event.timestamp)],
      ),
    );
    requireMatch(head === event.head, "The rolling log head differs.");
  }
  requireMatch(head === snapshot.head, "The final log head differs.");
  return {
    version: 1 as const,
    chainId: archive.chainId,
    inputLog: archive.inputLog,
    publisher: snapshot.publisher,
    policyHash: archive.policyHash,
    rulesHash: archive.card.rulesHash,
    week: archive.week,
    fromBlock: archive.fromBlock,
    commitments: { cardHash: snapshot.cardHash, head: snapshot.head, count: snapshot.count.toString() },
    block: {
      number: archive.throughBlock,
      hash: archive.throughBlockHash,
      timestamp: snapshot.throughTimestamp,
    },
    log: "matches_snapshot" as const,
    preimages: "verified" as const,
    signatures: "verified" as const,
    acceptance: "matches_declared_terms" as const,
    nonceUniqueness: "within_archive" as const,
    records: archive.records.length,
    forecasts,
    cutoffUpdates: archive.records.length - forecasts,
    rpcFinality: "not_verified" as const,
    runtime: "not_verified" as const,
    arithmetic: "not_verified" as const,
    marketAuthenticity: "not_verified" as const,
    settlementAuthorized: false as const,
    limitations: [
      "Pure checks trust the supplied chain snapshot; use the RPC verifier to acquire it independently.",
      "Candidate selection, initial prices, cutoff source authenticity, market results, holdings, funding and payout arithmetic are not authenticated.",
      "Nonce reuse in other weeks is not checked. Wallet signatures retain their existing domain without chainId or verifyingContract.",
      "Publisher censorship before a log entry is not detectable. A matching log is not UMA approval or settlement authority.",
    ],
  };
}

export async function verifyInputEvidenceRpc(client: PublicClient, input: unknown) {
  const archive = inputEvidenceSchema.parse(input);
  const fromBlock = BigInt(archive.fromBlock);
  const throughBlock = BigInt(archive.throughBlock);
  requireMatch(fromBlock <= throughBlock, "Invalid block range.");
  const [chainId, finalized, end] = await Promise.all([
    client.getChainId(),
    client.getBlock({ blockTag: "finalized" }),
    client.getBlock({ blockNumber: throughBlock }),
  ]);
  requireMatch(
    chainId === archive.chainId && finalized.number >= throughBlock && end.hash === archive.throughBlockHash,
    "The endpoint does not confirm the pinned finalized block.",
  );
  const params = { address: archive.inputLog, abi: INPUT_LOG_ABI, blockNumber: throughBlock } as const;
  const [publisher, policy, firstWeek, logChain, round, code] = await Promise.all([
    client.readContract({ ...params, functionName: "publisher" }),
    client.readContract({ ...params, functionName: "policyHash" }),
    client.readContract({ ...params, functionName: "firstWeek" }),
    client.readContract({ ...params, functionName: "chainId" }),
    client.readContract({
      ...params,
      functionName: "rounds",
      args: [BigInt((weekStartMs(archive.week) as number) / 1000)],
    }),
    client.getCode({ address: archive.inputLog, blockNumber: throughBlock }),
  ]);
  const snapshot: InputLogSnapshot = {
    chainId,
    inputLog: archive.inputLog,
    policyHash: policy,
    publisher: publisher.toLowerCase() as Address,
    firstWeek,
    fromBlock,
    throughBlock,
    throughBlockHash: end.hash,
    throughTimestamp: Number(end.timestamp),
    cardHash: round[0],
    head: round[1],
    count: round[2],
    events: [],
  };
  requireMatch(
    logChain === BigInt(chainId) &&
      code === inputLogRuntime({ ...snapshot, chainId: BigInt(snapshot.chainId) }),
    "The input log is not the known immutable release.",
  );
  const blocks = new Map<bigint, Awaited<ReturnType<PublicClient["getBlock"]>>>();
  for (let from = fromBlock; from <= throughBlock; from += 2000n) {
    const logs = await client.getLogs({
      address: archive.inputLog,
      events: parseAbi([
        "event CardPublished(uint64 indexed week, bytes32 indexed cardHash)",
        "event Accepted(uint64 indexed week, uint64 indexed sequence, bytes32 indexed commitment, bytes32 head)",
        "event CutoffsUpdated(uint64 indexed week, uint64 indexed sequence, bytes32 indexed commitment, bytes32 head)",
      ]),
      fromBlock: from,
      toBlock: from + 1999n < throughBlock ? from + 1999n : throughBlock,
      strict: true,
    });
    const relevant = logs.filter(
      (log) => log.args.week === BigInt((weekStartMs(archive.week) as number) / 1000),
    );
    const missing = [...new Set(relevant.map((log) => log.blockNumber))].filter(
      (number) => !blocks.has(number),
    );
    for (let offset = 0; offset < missing.length; offset += 20) {
      const fetched = await Promise.all(
        missing.slice(offset, offset + 20).map((blockNumber) => client.getBlock({ blockNumber })),
      );
      for (const block of fetched) blocks.set(block.number, block);
    }
    for (const log of relevant) {
      const block = blocks.get(log.blockNumber)!;
      requireMatch(
        !log.removed && block.hash === log.blockHash,
        "An event block hash differs from the canonical chain.",
      );
      const position = {
        blockNumber: log.blockNumber,
        blockHash: log.blockHash,
        logIndex: log.logIndex,
        timestamp: Number(block.timestamp),
      };
      snapshot.events.push(
        log.eventName === "CardPublished"
          ? { ...position, kind: "card", commitment: log.args.cardHash }
          : {
              ...position,
              kind: log.eventName === "Accepted" ? "forecast" : "cutoffs",
              commitment: log.args.commitment,
              sequence: log.args.sequence,
              head: log.args.head,
            },
      );
    }
  }
  const report = await verifyInputEvidence(archive, snapshot);
  requireMatch(
    (await client.getBlock({ blockNumber: throughBlock })).hash === end.hash,
    "The pinned block changed during verification.",
  );
  return {
    ...report,
    log: "matches_finalized_chain" as const,
    rpcFinality: "confirmed_by_rpc" as const,
    runtime: "known_release" as const,
    limitations: [
      "Chain facts and finality rely on the selected RPC endpoint; this is not a consensus light client.",
      ...report.limitations.slice(1),
    ],
  };
}
