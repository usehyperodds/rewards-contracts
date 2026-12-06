import { readFile } from "node:fs/promises";
import { createPublicClient, http } from "viem";
import { custodyManifest, verifyCustody } from "../tools/custody";

const usage =
  "bun scripts/custody.ts --rpc <https-url> --manifest <release.json> [--base-rpc <https-url>]";

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (!key || !["--rpc", "--manifest", "--base-rpc"].includes(key) || !value || options.has(key)) {
      throw new Error("Invalid arguments.");
    }
    options.set(key, value);
  }
  const rpc = options.get("--rpc");
  const path = options.get("--manifest");
  if (!rpc || !path || !["http:", "https:"].includes(new URL(rpc).protocol)) {
    throw new Error("A manifest and HTTP RPC URL are required.");
  }
  const manifest = custodyManifest.parse(JSON.parse(await readFile(path, "utf8")));
  const baseRpc = options.get("--base-rpc");
  if (
    (manifest.lock?.vault.verifier.model === "uma_ccip" && !baseRpc) ||
    (baseRpc && !["http:", "https:"].includes(new URL(baseRpc).protocol))
  )
    throw new Error("An explicit Base HTTP RPC URL is required for UMA verification.");
  const client = createPublicClient({ transport: http(rpc, { timeout: 15_000, retryCount: 0 }) });
  const base = baseRpc
    ? createPublicClient({ transport: http(baseRpc, { timeout: 15_000, retryCount: 0 }) })
    : undefined;
  const report = await verifyCustody(client, manifest, base);
  console.log(JSON.stringify(report, null, 2));
  if (report.custody !== "matches_manifest") process.exitCode = 1;
}

main().catch(() => {
  console.error(
    JSON.stringify({
      error: "Custody could not be verified. Check the manifest, arguments and RPC connection.",
      usage,
    }),
  );
  process.exitCode = 1;
});
