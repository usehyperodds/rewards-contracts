import { z } from "zod";
import { canonicalSettlementJson } from "./settlement";

export const BUILDER_ARCHIVE_LIMITS = {
  objects: 72,
  totalCompressedBytes: 8 * 1024 * 1024 * 1024,
  compressedBytes: 256 * 1024 * 1024,
  decompressedBytes: 2 * 1024 * 1024 * 1024,
  totalDecompressedBytes: 32 * 1024 * 1024 * 1024,
  lineBytes: 8 * 1024 * 1024,
  envelopesPerObject: 150_000,
  eventsPerEnvelope: 100_000,
  totalFills: 100_000_000,
  matchedRows: 100_000,
  reportBytes: 64 * 1024 * 1024,
} as const;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const addressPattern = /^0x[0-9a-fA-F]{40}$/;
const hashPattern = /^0x[0-9a-f]{64}$/;
const decimalPattern = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
const address = z.string().regex(/^0x[0-9a-f]{40}$/);
const hash = z.string().regex(hashPattern);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const nonnegative = z.number().finite().nonnegative();
const decimal = z.string().max(128).regex(decimalPattern);
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export class BuilderArchiveError extends Error {
  constructor(readonly code: "schema" | "coverage" | "limits" | "source") {
    super(`Builder archive ${code} validation failed.`);
    this.name = "BuilderArchiveError";
  }
}

function requireArchive(value: unknown, code: BuilderArchiveError["code"]): asserts value {
  if (!value) throw new BuilderArchiveError(code);
}

export function builderArchiveDay(day: string): number {
  const start = Date.parse(`${day}T00:00:00.000Z`);
  requireArchive(daySchema.safeParse(day).success && Number.isSafeInteger(start) && start >= 0, "schema");
  requireArchive(new Date(start).toISOString().slice(0, 10) === day, "schema");
  return start;
}

export function builderArchiveKeys(day: string): string[] {
  const start = builderArchiveDay(day);
  return Array.from({ length: 26 }, (_, index) => {
    const date = new Date(start + (index - 1) * HOUR);
    return `node_fills_by_block/hourly/${date.toISOString().slice(0, 10).replaceAll("-", "")}/${date.getUTCHours()}.lz4`;
  });
}

export function builderArchiveSourceHour(key: string): number {
  const match = /^node_fills_by_block\/hourly\/(\d{4})(\d{2})(\d{2})\/(0|[1-9]|1[0-9]|2[0-3])\.lz4$/.exec(
    key,
  );
  requireArchive(match, "source");
  return builderArchiveDay(`${match[1]}-${match[2]}-${match[3]}`) + Number(match[4]) * HOUR;
}

export const builderArchiveSourceSchema = z.strictObject({
  bucket: z.literal("hl-mainnet-node-data"),
  region: z.literal("ap-northeast-1"),
  key: z.string().regex(/^node_fills_by_block\/hourly\/\d{8}\/(?:[0-9]|1[0-9]|2[0-3])\.lz4$/),
  compressedBytes: integer.min(1).max(BUILDER_ARCHIVE_LIMITS.compressedBytes),
  sha256: hash,
  etag: z.string().regex(/^"[0-9a-f]{32}(?:-[1-9][0-9]{0,7})?"$/),
});
export type BuilderArchiveSource = z.infer<typeof builderArchiveSourceSchema>;

const pointSchema = z.strictObject({
  blockNumber: integer,
  blockTimeNs: z.string().regex(/^[0-9]{1,24}$/),
  sourceKey: z.string(),
});
const rowSchema = z.strictObject({
  user: address,
  time: integer,
  px: nonnegative,
  sz: nonnegative,
  rawPx: decimal,
  rawSz: decimal,
  coin: z.string().min(1).max(128),
  side: z.enum(["Bid", "Ask"]),
  crossed: z.boolean(),
  blockNumber: integer,
  eventIndex: integer.max(BUILDER_ARCHIVE_LIMITS.eventsPerEnvelope - 1),
  sourceKey: z.string(),
  builderFee: decimal.nullable(),
});
const sourceReportSchema = builderArchiveSourceSchema.extend({
  firstBlock: integer,
  lastBlock: integer,
  envelopes: integer.min(1).max(BUILDER_ARCHIVE_LIMITS.envelopesPerObject),
  decompressedBytes: integer.min(1).max(BUILDER_ARCHIVE_LIMITS.decompressedBytes).nullable(),
  decompressedSha256: hash.nullable(),
});
const reportSchema = z.strictObject({
  version: z.literal(1),
  sourceVersion: z.literal("hl-node-fills-v1"),
  day: daySchema,
  builder: address.refine((value) => !/^0x0{40}$/.test(value)),
  sourceAuthenticity: z.literal("not_verified"),
  safeToApprove: z.literal(false),
  settlementAuthorized: z.literal(false),
  rawBytesVerified: z.boolean(),
  coverage: z.strictObject({
    fromMs: integer,
    toExclusiveMs: integer,
    firstBlock: integer,
    lastBlock: integer,
    beforeStart: pointSchema,
    afterEnd: pointSchema,
    envelopes: integer,
    dayEnvelopes: integer,
    dayFills: integer,
    emptyEnvelopes: integer,
    complete: z.literal(true),
  }),
  sources: z.array(sourceReportSchema).min(1).max(BUILDER_ARCHIVE_LIMITS.objects),
  rows: z.array(rowSchema).max(BUILDER_ARCHIVE_LIMITS.matchedRows),
  limitations: z.array(z.string().max(256)).max(8),
});

export const builderArchiveReportSchema = reportSchema.superRefine((report, ctx) => {
  try {
    const start = builderArchiveDay(report.day);

    const coverage = report.coverage;
    requireArchive(coverage.fromMs === start && coverage.toExclusiveMs === start + DAY, "coverage");
    requireArchive(coverage.firstBlock === report.sources[0]!.firstBlock, "coverage");
    requireArchive(coverage.lastBlock === report.sources.at(-1)!.lastBlock, "coverage");
    requireArchive(coverage.envelopes === coverage.lastBlock - coverage.firstBlock + 1, "coverage");
    requireArchive(
      coverage.emptyEnvelopes <= coverage.envelopes && coverage.dayEnvelopes <= coverage.envelopes,
      "coverage",
    );
    requireArchive(
      coverage.dayFills >= report.rows.length && coverage.dayFills <= BUILDER_ARCHIVE_LIMITS.totalFills,
      "coverage",
    );
    let previous = coverage.firstBlock - 1;
    const sources = new Map<string, z.infer<typeof sourceReportSchema>>();
    let previousHour: number | null = null;
    let compressedBytes = 0;
    for (const source of report.sources) {
      const hour = builderArchiveSourceHour(source.key);
      requireArchive(previousHour === null || hour === previousHour + HOUR, "source");
      previousHour = hour;
      compressedBytes += source.compressedBytes;
      requireArchive(compressedBytes <= BUILDER_ARCHIVE_LIMITS.totalCompressedBytes, "limits");
      requireArchive(source.firstBlock === previous + 1 && source.lastBlock >= source.firstBlock, "coverage");
      requireArchive(source.envelopes === source.lastBlock - source.firstBlock + 1, "coverage");
      requireArchive(
        !report.rawBytesVerified || (source.decompressedBytes !== null && source.decompressedSha256 !== null),
        "source",
      );
      previous = source.lastBlock;
      sources.set(source.key, source);
    }
    for (const [point, boundary, before] of [
      [coverage.beforeStart, BigInt(start) * 1_000_000n - 1_000_000n, true],
      [coverage.afterEnd, BigInt(start + DAY) * 1_000_000n + 1_000_000n, false],
    ] as const) {
      const source = sources.get(point.sourceKey);
      requireArchive(
        source && point.blockNumber >= source.firstBlock && point.blockNumber <= source.lastBlock,
        "coverage",
      );
      requireArchive(
        before ? BigInt(point.blockTimeNs) < boundary : BigInt(point.blockTimeNs) >= boundary,
        "coverage",
      );
    }
    requireArchive(coverage.beforeStart.blockNumber < coverage.afterEnd.blockNumber, "coverage");
    let lastBlock = -1;
    let lastIndex = -1;
    for (const row of report.rows) {
      const source = sources.get(row.sourceKey);
      requireArchive(
        source && row.blockNumber >= source.firstBlock && row.blockNumber <= source.lastBlock,
        "coverage",
      );
      requireArchive(
        row.blockNumber > coverage.beforeStart.blockNumber && row.blockNumber < coverage.afterEnd.blockNumber,
        "coverage",
      );
      requireArchive(row.time >= start && row.time < start + DAY, "coverage");
      requireArchive(
        row.blockNumber > lastBlock || (row.blockNumber === lastBlock && row.eventIndex > lastIndex),
        "coverage",
      );
      requireArchive(
        Number(row.rawPx) === row.px &&
          Number(row.rawSz) === row.sz &&
          Number.isFinite(row.px * row.sz) &&
          row.px * row.sz >= 0,
        "schema",
      );
      requireArchive(
        row.builderFee === null || (Number.isFinite(Number(row.builderFee)) && Number(row.builderFee) >= 0),
        "schema",
      );
      lastBlock = row.blockNumber;
      lastIndex = row.eventIndex;
    }
  } catch {
    ctx.addIssue({ code: "custom", message: "Builder archive report is inconsistent." });
  }
});
export type BuilderArchiveReport = z.infer<typeof builderArchiveReportSchema>;

function record(value: unknown, keys: ReadonlySet<string>): Record<string, unknown> {
  requireArchive(value !== null && typeof value === "object" && !Array.isArray(value), "schema");
  requireArchive(
    Object.keys(value).every((key) => keys.has(key)),
    "schema",
  );
  return value as Record<string, unknown>;
}

const envelopeKeys = new Set(["local_time", "block_time", "block_number", "events"]);
const fillKeys = new Set([
  "coin",
  "px",
  "sz",
  "side",
  "time",
  "startPosition",
  "dir",
  "closedPnl",
  "hash",
  "oid",
  "crossed",
  "fee",
  "tid",
  "feeToken",
  "twapId",
  "builder",
  "builderFee",
  "subBuilders",
  "cloid",
  "deployerFee",
  "priorityGas",
  "liquidation",
]);
const subKeys = new Set(["b", "s"]);
const liquidationKeys = new Set(["liquidatedUser", "markPx", "method"]);

function numeric(value: unknown, minimum?: number): number {
  requireArchive(typeof value === "string" && value.length <= 128 && decimalPattern.test(value), "schema");
  const number = Number(value);
  requireArchive(Number.isFinite(number) && (minimum === undefined || number >= minimum), "schema");
  return number;
}
function text(value: unknown): asserts value is string {
  requireArchive(
    typeof value === "string" && value.length > 0 && value.length <= 128 && !/\p{Cc}/u.test(value),
    "schema",
  );
}
function account(value: unknown): asserts value is string {
  requireArchive(typeof value === "string" && addressPattern.test(value), "schema");
}
function uint(value: unknown): asserts value is number {
  requireArchive(typeof value === "number" && Number.isSafeInteger(value) && value >= 0, "schema");
}
function timestamp(value: unknown): bigint {
  requireArchive(typeof value === "string", "schema");
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.([0-9]{1,9}))?Z?$/.exec(value);
  requireArchive(match, "schema");
  const second = Date.parse(`${match[1]}Z`);
  requireArchive(
    Number.isSafeInteger(second) && second >= 0 && new Date(second).toISOString().slice(0, 19) === match[1],
    "schema",
  );
  return BigInt(second) * 1_000_000n + BigInt((match[2] ?? "").padEnd(9, "0"));
}

function fillRecord(value: unknown) {
  const fill = record(value, fillKeys);
  text(fill.coin);
  text(fill.dir);
  text(fill.feeToken);
  const px = numeric(fill.px, 0),
    sz = numeric(fill.sz, 0);
  requireArchive(Number.isFinite(px * sz) && px * sz >= 0, "schema");
  for (const key of ["startPosition", "closedPnl", "fee"]) numeric(fill[key]);
  for (const key of ["deployerFee", "priorityGas"]) if (key in fill) numeric(fill[key]);
  for (const key of ["time", "oid", "tid"]) uint(fill[key]);
  requireArchive(fill.side === "A" || fill.side === "B", "schema");
  requireArchive(
    typeof fill.crossed === "boolean" &&
      typeof fill.hash === "string" &&
      /^0x[0-9a-fA-F]{64}$/.test(fill.hash),
    "schema",
  );
  requireArchive("twapId" in fill, "schema");
  if (fill.twapId !== null) uint(fill.twapId);
  if ("cloid" in fill)
    requireArchive(typeof fill.cloid === "string" && /^0x[0-9a-fA-F]{32}$/.test(fill.cloid), "schema");
  if ("builder" in fill) {
    account(fill.builder);
    requireArchive(!/^0x0{40}$/i.test(fill.builder), "schema");
  }
  if ("builderFee" in fill) {
    numeric(fill.builderFee, 0);
    requireArchive("builder" in fill, "schema");
  }
  if ("subBuilders" in fill) {
    requireArchive(
      "builder" in fill && Array.isArray(fill.subBuilders) && fill.subBuilders.length <= 5,
      "schema",
    );
    const seen = new Set<string>();
    let total = 0;
    for (const value of fill.subBuilders) {
      const sub = record(value, subKeys);
      account(sub.b);
      uint(sub.s);
      const builder = sub.b.toLowerCase();
      requireArchive(
        !/^0x0{40}$/.test(builder) &&
          builder !== (fill.builder as string).toLowerCase() &&
          !seen.has(builder) &&
          sub.s > 0 &&
          sub.s <= 100_000,
        "schema",
      );
      seen.add(builder);
      total += sub.s;
    }
    requireArchive(total <= 100_000, "schema");
  }
  if ("liquidation" in fill) {
    const liquidation = record(fill.liquidation, liquidationKeys);
    account(liquidation.liquidatedUser);
    requireArchive(
      numeric(liquidation.markPx, 0) >= 0 && ["market", "backstop"].includes(String(liquidation.method)),
      "schema",
    );
  }
  return { fill, px, sz };
}

export async function checkBuilderArchive(options: {
  day: string;
  builder: string;
  sources: Iterable<{ source: BuilderArchiveSource; blocks: AsyncIterable<unknown> }>;
}): Promise<BuilderArchiveReport> {
  const start = builderArchiveDay(options.day),
    end = start + DAY;
  account(options.builder);
  requireArchive(!/^0x0{40}$/i.test(options.builder), "schema");
  const builder = options.builder.toLowerCase();

  const sources: BuilderArchiveReport["sources"] = [];
  const rows: BuilderArchiveReport["rows"] = [];
  let firstBlock = -1,
    lastBlock = -1,
    previousTime = -1n;
  let previousHour: number | null = null;
  let compressedBytes = 0;
  let envelopes = 0,
    emptyEnvelopes = 0,
    dayEnvelopes = 0,
    dayFills = 0,
    totalFills = 0;
  let beforeStart: BuilderArchiveReport["coverage"]["beforeStart"] | null = null;
  let afterEnd: BuilderArchiveReport["coverage"]["afterEnd"] | null = null;
  for (const item of options.sources) {
    const source = builderArchiveSourceSchema.parse(item.source);
    const hour = builderArchiveSourceHour(source.key);
    requireArchive(
      sources.length < BUILDER_ARCHIVE_LIMITS.objects &&
        (previousHour === null || hour === previousHour + HOUR),
      "source",
    );
    previousHour = hour;
    compressedBytes += source.compressedBytes;
    requireArchive(compressedBytes <= BUILDER_ARCHIVE_LIMITS.totalCompressedBytes, "limits");
    const hourStart = BigInt(hour) * 1_000_000n;
    let count = 0,
      sourceFirst = -1;
    for await (const value of item.blocks) {
      const block = record(value, envelopeKeys);
      uint(block.block_number);
      const local = timestamp(block.local_time),
        time = timestamp(block.block_time);
      requireArchive(local >= hourStart && local < hourStart + BigInt(HOUR) * 1_000_000n, "source");
      requireArchive(
        time >= previousTime && (lastBlock === -1 || block.block_number === lastBlock + 1),
        "coverage",
      );
      requireArchive(
        Array.isArray(block.events) && block.events.length <= BUILDER_ARCHIVE_LIMITS.eventsPerEnvelope,
        "limits",
      );
      requireArchive(++count <= BUILDER_ARCHIVE_LIMITS.envelopesPerObject, "limits");
      if (firstBlock === -1) firstBlock = block.block_number;
      if (sourceFirst === -1) sourceFirst = block.block_number;
      lastBlock = block.block_number;
      previousTime = time;
      envelopes++;
      if (block.events.length === 0) emptyEnvelopes++;
      if (time >= BigInt(start) * 1_000_000n && time < BigInt(end) * 1_000_000n) dayEnvelopes++;
      const point = { blockNumber: block.block_number, blockTimeNs: time.toString(), sourceKey: source.key };
      if (time < BigInt(start) * 1_000_000n - 1_000_000n) beforeStart = point;
      if (!afterEnd && time >= BigInt(end) * 1_000_000n + 1_000_000n) afterEnd = point;
      for (const [eventIndex, event] of block.events.entries()) {
        requireArchive(++totalFills <= BUILDER_ARCHIVE_LIMITS.totalFills, "limits");
        requireArchive(Array.isArray(event) && event.length === 2, "schema");
        account(event[0]);
        const { fill, px, sz } = fillRecord(event[1]);
        const fillTime = fill.time as number;
        const offset = BigInt(fillTime) * 1_000_000n - time;
        requireArchive(offset >= -1_000_000n && offset <= 1_000_000n, "coverage");
        if (fillTime < start || fillTime >= end) continue;
        dayFills++;
        if (typeof fill.builder !== "string" || fill.builder.toLowerCase() !== builder) continue;
        requireArchive(rows.length < BUILDER_ARCHIVE_LIMITS.matchedRows, "limits");
        rows.push({
          user: event[0].toLowerCase(),
          time: fillTime,
          px,
          sz,
          rawPx: fill.px as string,
          rawSz: fill.sz as string,
          coin: fill.coin as string,
          side: fill.side === "B" ? "Bid" : "Ask",
          crossed: fill.crossed as boolean,
          blockNumber: block.block_number,
          eventIndex,
          sourceKey: source.key,
          builderFee: (fill.builderFee as string | undefined) ?? null,
        });
      }
    }
    requireArchive(count > 0, "coverage");
    sources.push({
      ...source,
      firstBlock: sourceFirst,
      lastBlock,
      envelopes: count,
      decompressedBytes: null,
      decompressedSha256: null,
    });
  }
  requireArchive(sources.length > 0 && beforeStart && afterEnd, "coverage");
  const report: BuilderArchiveReport = {
    version: 1,
    sourceVersion: "hl-node-fills-v1",
    day: options.day,
    builder,
    sourceAuthenticity: "not_verified",
    safeToApprove: false,
    settlementAuthorized: false,
    rawBytesVerified: false,
    coverage: {
      fromMs: start,
      toExclusiveMs: end,
      firstBlock,
      lastBlock,
      beforeStart,
      afterEnd,
      envelopes,
      dayEnvelopes,
      dayFills,
      emptyEnvelopes,
      complete: true,
    },
    sources,
    rows,
    limitations: [
      "Official archive observations require independent source authentication and replay.",
      "A contiguous archived day is not cryptographic proof of complete chain history.",
      "Node block/event order is preserved; rounded volume and settlement approval are separate checks.",
    ],
  };
  builderArchiveReportSchema.parse(report);
  requireArchive(
    Buffer.byteLength(canonicalSettlementJson(report)) <= BUILDER_ARCHIVE_LIMITS.reportBytes,
    "limits",
  );
  return report;
}
