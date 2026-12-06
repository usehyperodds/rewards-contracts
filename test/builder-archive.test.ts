import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { volumeOf } from "../tools/payout";
import { inspectBuilderArchiveFiles } from "../scripts/builder-archive";
import {
  BUILDER_ARCHIVE_LIMITS,
  BuilderArchiveError,
  builderArchiveKeys,
  builderArchiveReportSchema,
  checkBuilderArchive,
} from "../tools/builder-archive";

const day = "2026-11-30";
const start = Date.parse(`${day}T00:00:00Z`);
const end = start + 86_400_000;
const builder = "0x1111111111111111111111111111111111111111";
const other = "0x2222222222222222222222222222222222222222";
const user = "0x3333333333333333333333333333333333333333";
const hash = (data: string | Buffer) => `0x${createHash("sha256").update(data).digest("hex")}`;
const paths: string[] = [];
afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function fixture() {
  return builderArchiveKeys(day).map((key, index) => {
    const time = new Date(start + (index - 1) * 3_600_000 + 1_800_000).toISOString();
    return {
      source: {
        bucket: "hl-mainnet-node-data" as const,
        region: "ap-northeast-1" as const,
        key,
        compressedBytes: 1,
        sha256: hash(key),
        etag: '"0123456789abcdef0123456789abcdef"',
      },
      blocks: [{ local_time: time, block_time: time, block_number: 100 + index, events: [] as unknown[] }],
    };
  });
}
function fill(time = start + 1_800_000, overrides: Record<string, unknown> = {}) {
  return {
    coin: "xyz:XYZ100",
    px: "12.50",
    sz: "2.0",
    side: "B",
    time,
    startPosition: "0.0",
    dir: "Open Long",
    closedPnl: "0.0",
    hash: `0x${"a".repeat(64)}`,
    oid: 10,
    crossed: true,
    fee: "-0.01",
    tid: 20,
    feeToken: "USDC",
    twapId: null,
    builder,
    ...overrides,
  };
}
function sources(data: ReturnType<typeof fixture>) {
  return data.map((item) => ({
    source: item.source,
    blocks: (async function* () {
      for (const block of item.blocks) yield block;
    })(),
  }));
}
function check(data = fixture()) {
  return checkBuilderArchive({ day, builder, sources: sources(data) });
}
function renumber(data: ReturnType<typeof fixture>) {
  let number = 100;
  for (const item of data) for (const block of item.blocks) block.block_number = number++;
}

async function files(data = fixture(), decoder = "cat") {
  const dir = await mkdtemp(join(tmpdir(), "builder-archive-test-"));
  paths.push(dir);
  const executable = join(dir, "decoder");
  await writeFile(executable, `#!/bin/sh\n${decoder}\n`);
  await chmod(executable, 0o700);
  const entries = [];
  for (const item of data) {
    const parts = item.source.key.split("/");
    const file = `${parts[2]}-${parts[3]}`;
    const bytes = item.blocks.map((block) => JSON.stringify(block) + "\n").join("");
    await writeFile(join(dir, file), bytes);
    entries.push({ ...item.source, file, compressedBytes: Buffer.byteLength(bytes), sha256: hash(bytes) });
  }
  const manifest = join(dir, "manifest.json");
  await writeFile(manifest, JSON.stringify({ version: 1, day, builder, sources: entries }));
  return { dir, manifest, executable, entries };
}

describe("streaming builder archive", () => {
  test("requires the complete observed day including empty contiguous blocks, without claiming raw-byte authentication", async () => {
    const report = await check();
    expect(report.coverage).toMatchObject({
      complete: true,
      envelopes: 26,
      dayEnvelopes: 24,
      dayFills: 0,
      emptyEnvelopes: 26,
    });
    expect(report.sources).toHaveLength(26);
    expect(report.rawBytesVerified).toBe(false);
    expect(report.sourceAuthenticity).toBe("not_verified");
    expect(report.safeToApprove).toBe(false);
    expect(report.rows).toEqual([]);
  });

  test("preserves primary zero-fee fills, both participants, identical fills and original event order", async () => {
    const data = fixture();
    data[1]!.blocks[0]!.events = [
      [user, fill()],
      [other, fill(undefined, { side: "A", builderFee: "0" })],
      [user, fill()],
    ];
    const report = await check(data);
    expect(report.rows.map((row) => [row.user, row.eventIndex, row.side, row.builderFee])).toEqual([
      [user, 0, "Bid", null],
      [other, 1, "Ask", "0"],
      [user, 2, "Bid", null],
    ]);
    expect(volumeOf(report.rows, user, start, end)).toBe(50);
    expect(report.rows[0]).toMatchObject({ rawPx: "12.50", rawSz: "2.0", px: 12.5, sz: 2, blockNumber: 101 });
  });

  test("keeps zero-price and zero-size fills without inventing notional", async () => {
    const data = fixture();
    data[1]!.blocks[0]!.events = [
      [user, fill(undefined, { px: "0" })],
      [user, fill(undefined, { sz: "0" })],
    ];
    const report = await check(data);
    expect(report.rows).toHaveLength(2);
    expect(volumeOf(report.rows, user, start, end)).toBe(0);
  });

  test("uses actual timestamp witnesses instead of requiring a fixed number of objects", async () => {
    const data = fixture();
    data.shift();
    data[0]!.blocks.unshift({
      local_time: "2026-11-30T00:00:00.000Z",
      block_time: "2026-11-29T23:59:59.998Z",
      block_number: 0,
      events: [],
    });
    renumber(data);
    const report = await check(data);
    expect(report.sources).toHaveLength(25);
    expect(report.coverage.complete).toBe(true);
    expect(builderArchiveReportSchema.safeParse(report).success).toBe(true);
  });

  test("ignores sub-only attribution and includes a primary that forwards the entire fee", async () => {
    const data = fixture();
    data[1]!.blocks[0]!.events = [
      [
        user,
        fill(undefined, { builder: other, builderFee: "0.1", subBuilders: [{ b: builder, s: 100_000 }] }),
      ],
      [user, fill(undefined, { builderFee: "0.1", subBuilders: [{ b: other, s: 100_000 }] })],
    ];
    const report = await check(data);
    expect(report.coverage.dayFills).toBe(2);
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]?.eventIndex).toBe(1);
    expect(volumeOf(report.rows, user, start, end)).toBe(25);
  });

  test("uses fill milliseconds at midnight and accepts only a one-millisecond block-time offset", async () => {
    const data = fixture();
    data[0]!.blocks.push({
      local_time: "2026-11-29T23:59:59.999600000",
      block_time: "2026-11-29T23:59:59.999500000",
      block_number: 0,
      events: [[user, fill(start)]],
    });
    data[25]!.blocks.unshift({
      local_time: "2026-12-01T00:00:00.001000000",
      block_time: "2026-11-30T23:59:59.999500000",
      block_number: 0,
      events: [
        [user, fill(end - 1)],
        [user, fill(end)],
      ],
    });
    renumber(data);
    const report = await check(data);
    expect(report.rows.map((row) => row.time)).toEqual([start, end - 1]);
    expect(report.rows.map((row) => row.sourceKey)).toEqual([data[0]!.source.key, data[25]!.source.key]);
    data[0]!.blocks[1]!.events = [[user, fill(start + 1)]];
    await expect(check(data)).rejects.toThrow(BuilderArchiveError);
  });

  for (const mutation of [
    "gap",
    "duplicate",
    "out_of_order",
    "time_regression",
    "missing_neighbor",
    "wrong_hour",
    "wrong_key",
  ] as const) {
    test(`rejects ${mutation} coverage`, async () => {
      const data = fixture();
      if (mutation === "gap") data[5]!.blocks[0]!.block_number++;
      if (mutation === "duplicate") data[5]!.blocks[0]!.block_number--;
      if (mutation === "out_of_order") [data[5], data[6]] = [data[6]!, data[5]!];
      if (mutation === "time_regression") data[5]!.blocks[0]!.block_time = data[3]!.blocks[0]!.block_time;
      if (mutation === "missing_neighbor") data.pop();
      if (mutation === "wrong_hour") data[5]!.blocks[0]!.local_time = data[4]!.blocks[0]!.local_time;
      if (mutation === "wrong_key") data[5]!.source.key = data[4]!.source.key;
      await expect(check(data)).rejects.toThrow();
    });
  }

  for (const invalid of [
    { builder: null },
    { builder: "invalid" },
    { builderFee: "-1" },
    { subBuilders: null },
    { subBuilders: [{ b: other, s: 100_001 }] },
    { subBuilders: [{ b: other, s: 50_000, extra: true }] },
    {
      subBuilders: [
        { b: other, s: 1 },
        { b: other, s: 2 },
      ],
    },
    { subBuilders: [{ b: builder, s: 1 }] },
    { px: "Infinity" },
    { px: "-1" },
    { sz: "-1" },
    { px: "1e3" },
    { oid: Number.MAX_SAFE_INTEGER + 1 },
    { time: start + 1_800_001.5 },
    { unknownBuilderField: other },
  ]) {
    test(`rejects malformed fill ${JSON.stringify(invalid)}`, async () => {
      const data = fixture();
      data[1]!.blocks[0]!.events = [[user, fill(undefined, invalid)]];
      await expect(check(data)).rejects.toThrow(BuilderArchiveError);
    });
  }

  test("rejects malformed unrelated fills instead of hiding them through the builder filter", async () => {
    const data = fixture();
    data[1]!.blocks[0]!.events = [
      [user, fill(undefined, { builder: other, subBuilders: [{ b: user, s: "100" }] })],
    ];
    await expect(check(data)).rejects.toThrow(BuilderArchiveError);
  });

  test("report validation rejects forged coverage, duplicate row positions and different source domains", async () => {
    const data = fixture();
    data[1]!.blocks[0]!.events = [[user, fill()]];
    const report = await check(data);
    for (const mutate of [
      (r: typeof report) => {
        r.coverage.envelopes++;
      },
      (r: typeof report) => {
        r.rows.push({ ...r.rows[0]! });
      },
      (r: typeof report) => {
        r.rows[0]!.sourceKey = r.sources[2]!.key;
      },
      (r: typeof report) => {
        r.rows[0]!.time = end;
      },
      (r: typeof report) => {
        r.sources[2]!.firstBlock++;
      },
      (r: typeof report) => {
        r.rawBytesVerified = true;
      },
      (r: typeof report) => {
        r.rows[0]!.rawPx = "13";
      },
    ]) {
      const changed = structuredClone(report);
      mutate(changed);
      expect(builderArchiveReportSchema.safeParse(changed).success).toBe(false);
    }
  });

  test("bounds source declarations before reading any blocks", async () => {
    const data = fixture();
    data[0]!.source.compressedBytes = BUILDER_ARCHIVE_LIMITS.compressedBytes + 1;
    await expect(check(data)).rejects.toThrow();
  });
});

describe("file-only builder archive CLI", () => {
  test("hashes the bytes passed to the decoder and emits canonical evidence without local paths", async () => {
    const options = await files();
    const result = await inspectBuilderArchiveFiles(options);
    expect(result.report.rawBytesVerified).toBe(true);
    expect(
      result.report.sources.every((source) => source.decompressedSha256 && source.decompressedBytes),
    ).toBe(true);
    expect(result.canonical.endsWith("\n")).toBe(false);
    expect(result.sha256).toBe(hash(result.canonical));
    expect(result.canonical).not.toContain(options.dir);
    expect(result.report.sourceAuthenticity).toBe("not_verified");
  });

  test("rejects corrupted source bytes, incorrect declared hashes and truncated lines", async () => {
    for (const mode of ["bytes", "hash", "truncated"] as const) {
      const options = await files();
      const file = join(options.dir, options.entries[3]!.file);
      if (mode === "hash") {
        options.entries[3]!.sha256 = hash("wrong");
        await writeFile(
          options.manifest,
          JSON.stringify({ version: 1, day, builder, sources: options.entries }),
        );
      } else {
        const bytes = await readFile(file, "utf8");
        await writeFile(
          file,
          mode === "bytes" ? bytes.replace('"events":[]', '"events":{}') : bytes.trimEnd(),
        );
      }
      await expect(inspectBuilderArchiveFiles(options)).rejects.toThrow();
    }
  });

  test("rejects failed decompression and duplicate JSON object keys", async () => {
    await expect(inspectBuilderArchiveFiles(await files(fixture(), "exit 1"))).rejects.toThrow();
    const options = await files();
    const file = join(options.dir, options.entries[0]!.file);
    const bytes = (await readFile(file, "utf8")).replace('"events":[]', '"events":[],"events":[]');
    await writeFile(file, bytes);
    options.entries[0]!.compressedBytes = Buffer.byteLength(bytes);
    options.entries[0]!.sha256 = hash(bytes);
    await writeFile(options.manifest, JSON.stringify({ version: 1, day, builder, sources: options.entries }));
    await expect(inspectBuilderArchiveFiles(options)).rejects.toThrow(BuilderArchiveError);
  });
});
