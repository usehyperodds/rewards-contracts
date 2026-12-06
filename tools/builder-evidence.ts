import { weekStartMs } from "./payout";
import { z } from "zod";
import { type BuilderArchiveReport, builderArchiveSourceHour } from "./builder-archive";
import { canonicalSettlementJson } from "./settlement";

export const BUILDER_SOURCE_VERSION = "hl-node-fills-v1";
const DAY_MS = 86400_000;
const hash = z
  .string()
  .regex(/^0x[0-9a-f]{64}$/)
  .refine((value) => !/^0x0+$/.test(value));
const address = z
  .string()
  .regex(/^0x[0-9a-f]{40}$/)
  .refine((value) => !/^0x0+$/.test(value));
export const builderSourceDaySchema = z.string().refine((value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
});

export const builderSourceConfigSchema = z.strictObject({
  sourceVersion: z.literal(BUILDER_SOURCE_VERSION),
  chainId: z.literal(8453),
  inputLog: address,
  policyHash: hash,
  rulesHash: hash,
  builder: address,
  firstWeek: z.string().refine((value) => weekStartMs(value) !== null),
});
export type BuilderSourceConfig = z.infer<typeof builderSourceConfigSchema>;
export const builderSourceReferenceSchema = z.strictObject({
  day: builderSourceDaySchema,
  uri: z.string().max(2048),
  sha256: hash,
});
export type BuilderSourceReference = z.infer<typeof builderSourceReferenceSchema>;
export interface BuilderSourceWeekReference {
  week: string;
  uri: string;
  sha256: string;
}
export function builderSourceUrl(input: BuilderSourceReference): URL {
  const reference = builderSourceReferenceSchema.parse(input);
  const url = new URL(reference.uri);
  const path =
    /^\/usehyperodds\/rewards-contracts\/([0-9a-f]{40})\/builder-sources\/(\d{4}-\d{2}-\d{2})\/(0x[0-9a-f]{64})\.json$/.exec(
      url.pathname,
    );
  if (
    url.origin !== "https://raw.githubusercontent.com" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    reference.uri !== url.href ||
    !path ||
    path[2] !== reference.day ||
    path[3] !== reference.sha256
  )
    throw new Error("The builder report must use its exact immutable public repository path.");
  return url;
}

export function builderSourceWeek(config: BuilderSourceConfig, week: string, days: BuilderSourceReference[]) {
  const domain = builderSourceConfigSchema.parse(config);
  const start = weekStartMs(week);
  if (start === null || week < domain.firstWeek || days.length !== 7)
    throw new Error("A builder week requires exactly seven covered UTC days.");
  const references = days.map((input, index) => {
    const reference = builderSourceReferenceSchema.parse(input);
    if (reference.day !== new Date(start + index * DAY_MS).toISOString().slice(0, 10))
      throw new Error("Builder day references are missing, repeated or out of order.");
    builderSourceUrl(reference);
    return reference;
  });
  return {
    version: 1 as const,
    kind: "hyperodds-builder-source-week" as const,
    config: domain,
    week,
    days: references,
    mode: "supervised" as const,
    sourceAuthenticity: "not_verified" as const,
    rawSourceVerification: "not_performed" as const,
    settlementAuthorized: false as const,
  };
}

export function builderSourceWeekUrl(reference: BuilderSourceWeekReference): URL {
  if (weekStartMs(reference.week) === null) throw new Error("Invalid builder source week.");
  const url = new URL(reference.uri);
  const path =
    /^\/usehyperodds\/rewards-contracts\/([0-9a-f]{40})\/builder-sources\/weeks\/(\d{4}-\d{2}-\d{2})\/(0x[0-9a-f]{64})\.json$/.exec(
      url.pathname,
    );
  if (
    url.origin !== "https://raw.githubusercontent.com" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    reference.uri !== url.href ||
    !path ||
    path[2] !== reference.week ||
    path[3] !== reference.sha256
  )
    throw new Error("The builder week manifest must use its exact immutable repository path.");
  return url;
}

/** Reports must first pass builderArchiveReportSchema; this checks consistency across them. */
export function builderSourceObjects(reports: readonly BuilderArchiveReport[]) {
  const objects = new Map<string, BuilderArchiveReport["sources"][number]>();
  const positions = new Set<string>();
  for (const report of reports) {
    for (const source of report.sources) {
      const prior = objects.get(source.key);
      if (prior && canonicalSettlementJson(prior) !== canonicalSettlementJson(source))
        throw new Error("Shared builder source objects have conflicting revisions or coverage.");
      objects.set(source.key, source);
    }
    for (const row of report.rows) {
      const position = `${row.sourceKey}:${row.blockNumber}:${row.eventIndex}`;
      if (positions.has(position))
        throw new Error("A selected builder event occurs in more than one day report.");
      positions.add(position);
    }
  }
  const ordered = [...objects.values()].sort(
    (a, b) => builderArchiveSourceHour(a.key) - builderArchiveSourceHour(b.key),
  );
  for (let index = 1; index < ordered.length; index++) {
    const previous = ordered[index - 1]!;
    const current = ordered[index]!;
    if (
      builderArchiveSourceHour(current.key) !== builderArchiveSourceHour(previous.key) + 3600_000 ||
      current.firstBlock !== previous.lastBlock + 1
    )
      throw new Error("Weekly builder source hours or block ranges have a gap or overlap.");
  }
  return ordered;
}
