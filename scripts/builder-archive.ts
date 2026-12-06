import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  BUILDER_ARCHIVE_LIMITS,
  BuilderArchiveError,
  type BuilderArchiveSource,
  builderArchiveReportSchema,
  builderArchiveSourceSchema,
  checkBuilderArchive,
} from "../tools/builder-archive";
import { canonicalSettlementJson } from "../tools/settlement";

const usage =
  "bun scripts/builder-archive.ts --manifest <local.json> [--lz4 <executable>]";
const manifestSchema = z.strictObject({
  version: z.literal(1),
  day: z.string(),
  builder: z.string(),
  sources: z
    .array(
      builderArchiveSourceSchema.extend({
        file: z.string().regex(/^\d{8}-(?:[0-9]|1[0-9]|2[0-3])\.lz4$/),
      }),
    )
    .min(1)
    .max(BUILDER_ARCHIVE_LIMITS.objects),
});
type Decoded = { bytes: number; sha256: string };

async function* decode(options: {
  path: string;
  source: BuilderArchiveSource;
  executable: string;
  completed: Map<string, Decoded>;
  total: { bytes: number };
}): AsyncGenerator<unknown> {
  const child = spawn(options.executable, ["-d", "-c"], { stdio: ["pipe", "pipe", "pipe"] });
  let pipeFailed = false;
  let stderrBytes = 0;
  child.stdin.on("error", () => {
    pipeFailed = true;
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (stderrBytes > 64 * 1024) child.kill();
  });
  const closed = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  const timer = setTimeout(() => child.kill(), 120_000);
  const input = createReadStream(options.path, { highWaterMark: 64 * 1024 });
  const compressed = createHash("sha256"),
    decoded = createHash("sha256");
  let compressedBytes = 0,
    decodedBytes = 0,
    lines = 0;
  const inputResult = (async () => {
    for await (const chunk of input) {
      const bytes = chunk as Buffer;
      compressedBytes += bytes.length;
      if (compressedBytes > options.source.compressedBytes || pipeFailed)
        throw new BuilderArchiveError("source");
      compressed.update(bytes);
      if (!child.stdin.write(bytes))
        await Promise.race([
          once(child.stdin, "drain"),
          closed.then(() => {
            throw new BuilderArchiveError("source");
          }),
        ]);
    }
    child.stdin.end();
  })().then(
    () => null,
    () => {
      child.kill();
      return new BuilderArchiveError("source");
    },
  );
  let pending = Buffer.alloc(0);
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  try {
    for await (const chunk of child.stdout) {
      const bytes = chunk as Buffer;
      decodedBytes += bytes.length;
      options.total.bytes += bytes.length;
      if (
        decodedBytes > BUILDER_ARCHIVE_LIMITS.decompressedBytes ||
        options.total.bytes > BUILDER_ARCHIVE_LIMITS.totalDecompressedBytes
      )
        throw new BuilderArchiveError("limits");
      decoded.update(bytes);
      pending = Buffer.concat([pending, bytes]);
      let newline = pending.indexOf(10);
      while (newline !== -1) {
        if (newline > BUILDER_ARCHIVE_LIMITS.lineBytes || ++lines > BUILDER_ARCHIVE_LIMITS.envelopesPerObject)
          throw new BuilderArchiveError("limits");
        const line = utf8.decode(pending.subarray(0, newline));
        const value: unknown = JSON.parse(line);
        // The archived writer emits compact JSON. This also rejects duplicate object keys.
        if (JSON.stringify(value) !== line) throw new BuilderArchiveError("schema");
        yield value;
        pending = pending.subarray(newline + 1);
        newline = pending.indexOf(10);
      }
      if (pending.length > BUILDER_ARCHIVE_LIMITS.lineBytes) throw new BuilderArchiveError("limits");
    }
    const inputError = await inputResult;
    if (
      inputError ||
      pipeFailed ||
      (await closed) !== 0 ||
      stderrBytes > 64 * 1024 ||
      pending.length ||
      lines === 0 ||
      compressedBytes !== options.source.compressedBytes ||
      `0x${compressed.digest("hex")}` !== options.source.sha256
    )
      throw new BuilderArchiveError("source");
    options.completed.set(options.source.key, { bytes: decodedBytes, sha256: `0x${decoded.digest("hex")}` });
  } finally {
    clearTimeout(timer);
    input.destroy();
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill();
    await inputResult;
    await closed;
  }
}

export async function inspectBuilderArchiveFiles(options: { manifest: string; executable?: string }) {
  const handle = await open(options.manifest, "r");
  let raw: Buffer;
  try {
    const buffer = Buffer.alloc(256 * 1024 + 1);
    const read = await handle.read(buffer, 0, buffer.length, 0);
    if (read.bytesRead > 256 * 1024) throw new BuilderArchiveError("limits");
    raw = buffer.subarray(0, read.bytesRead);
  } finally {
    await handle.close();
  }
  const manifest = manifestSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
  const completed = new Map<string, Decoded>();
  const total = { bytes: 0 };
  const sources = manifest.sources.map(({ file, ...source }) => {
    const parts = source.key.split("/");
    if (file !== `${parts[2]}-${parts[3]}`) throw new BuilderArchiveError("source");
    return {
      source,
      blocks: decode({
        path: join(dirname(options.manifest), file),
        source,
        executable: options.executable ?? "lz4",
        completed,
        total,
      }),
    };
  });
  const report = await checkBuilderArchive({ day: manifest.day, builder: manifest.builder, sources });
  for (const source of report.sources) {
    const proof = completed.get(source.key);
    if (!proof) throw new BuilderArchiveError("source");
    source.decompressedBytes = proof.bytes;
    source.decompressedSha256 = proof.sha256;
  }
  report.rawBytesVerified = true;
  builderArchiveReportSchema.parse(report);
  const canonical = canonicalSettlementJson(report);
  if (Buffer.byteLength(canonical) > BUILDER_ARCHIVE_LIMITS.reportBytes)
    throw new BuilderArchiveError("limits");
  return { report, canonical, sha256: `0x${createHash("sha256").update(canonical).digest("hex")}` };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index],
      value = args[index + 1];
    if (!key || !["--manifest", "--lz4"].includes(key) || !value || values.has(key))
      throw new BuilderArchiveError("schema");
    values.set(key, value);
  }
  const manifest = values.get("--manifest");
  if (!manifest) throw new BuilderArchiveError("schema");
  const result = await inspectBuilderArchiveFiles({ manifest, executable: values.get("--lz4") });
  process.stdout.write(result.canonical);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(
      JSON.stringify({
        status: "unavailable_or_invalid",
        settlementAuthorized: false,
        error: error instanceof BuilderArchiveError ? error.code : "source",
        usage,
      }),
    );
    process.exitCode = 1;
  });
}
