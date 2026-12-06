import { describe, expect, test } from "bun:test";
import { builderArchiveKeys, checkBuilderArchive } from "../tools/builder-archive";
import {
  BUILDER_SOURCE_VERSION,
  type BuilderSourceConfig,
  builderSourceConfigSchema,
  builderSourceObjects,
  builderSourceUrl,
  builderSourceWeek,
  builderSourceWeekUrl,
} from "../tools/builder-evidence";
import { canonicalSettlementJson } from "../tools/settlement";

const week = "2026-12-07";
const start = Date.parse(`${week}T00:00:00Z`);
const hash = `0x${"1".repeat(64)}`;
const builder = `0x${"2".repeat(40)}`;
const base = `https://raw.githubusercontent.com/usehyperodds/rewards-contracts/${"a".repeat(40)}/builder-sources`;
const config: BuilderSourceConfig = {
  sourceVersion: BUILDER_SOURCE_VERSION,
  chainId: 8453,
  inputLog: `0x${"3".repeat(40)}`,
  policyHash: hash,
  rulesHash: `0x${"4".repeat(64)}`,
  builder,
  firstWeek: week,
};
const days = Array.from({ length: 7 }, (_, index) => {
  const day = new Date(start + index * 86400_000).toISOString().slice(0, 10);
  return { day, sha256: hash, uri: `${base}/${day}/${hash}.json` };
});

async function report(day: string) {
  const from = Date.parse(`${day}T00:00:00Z`);
  const first = 100 + (from - start) / 3600_000;
  const sources = builderArchiveKeys(day).map((key, index) => {
    const time = new Date(from + (index - 1) * 3600_000 + 1800_000).toISOString();
    return {
      source: {
        bucket: "hl-mainnet-node-data" as const,
        region: "ap-northeast-1" as const,
        key,
        compressedBytes: 1,
        sha256: hash,
        etag: `"${"a".repeat(32)}"`,
      },
      blocks: (async function* () {
        yield { local_time: time, block_time: time, block_number: first + index, events: [] };
      })(),
    };
  });
  return checkBuilderArchive({ day, builder, sources });
}

describe("public builder evidence", () => {
  test("binds the exact source domain and ordered day references without granting authority", () => {
    const manifest = builderSourceWeek(config, week, days);
    expect(manifest).toMatchObject({
      config,
      week,
      days,
      mode: "supervised",
      sourceAuthenticity: "not_verified",
      rawSourceVerification: "not_performed",
      settlementAuthorized: false,
    });
    expect(builderSourceConfigSchema.safeParse({ ...config, chainId: 4663 }).success).toBe(false);
    expect(() => builderSourceWeek(config, week, days.slice(1))).toThrow("seven");
    expect(() => builderSourceWeek(config, week, [...days].reverse())).toThrow("order");
    expect(() => builderSourceWeek(config, "2026-11-30", days)).toThrow("covered");
    const changed = builderSourceWeek({ ...config, rulesHash: hash }, week, days);
    expect(canonicalSettlementJson(changed)).not.toBe(canonicalSettlementJson(manifest));
  });

  test("requires exact immutable public paths for days and weekly manifests", () => {
    const reference = { week, uri: `${base}/weeks/${week}/${hash}.json`, sha256: hash };
    expect(builderSourceUrl(days[0]!).href).toBe(days[0]!.uri);
    expect(builderSourceWeekUrl(reference).href).toBe(reference.uri);
    for (const uri of [
      reference.uri.replace("a".repeat(40), "main"),
      reference.uri.replace("2026-12-07", "2026-12-14"),
      `${reference.uri}?token=private`,
      reference.uri.replace("raw.githubusercontent.com", "example.com"),
    ])
      expect(() => builderSourceWeekUrl({ ...reference, uri })).toThrow();
  });

  test("unifies shared raw objects without treating checksums as source authentication", async () => {
    const reports = await Promise.all(days.map((day) => report(day.day)));
    expect(builderSourceObjects(reports)).toHaveLength(170);
    expect(reports.every((item) => item.sourceAuthenticity === "not_verified")).toBe(true);
    expect(reports.every((item) => !item.rawBytesVerified && !item.settlementAuthorized)).toBe(true);
    const changed = structuredClone(reports);
    changed[1]!.sources[0]!.sha256 = `0x${"9".repeat(64)}`;
    expect(() => builderSourceObjects(changed)).toThrow("conflicting");
  });

  test("rejects gaps between otherwise valid day ranges", async () => {
    const first = await report(days[0]!.day);
    const later = await report(days[2]!.day);
    expect(() => builderSourceObjects([first, later])).toThrow("gap or overlap");
  });
});
