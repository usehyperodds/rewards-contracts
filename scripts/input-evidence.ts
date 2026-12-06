import { readFile } from "node:fs/promises";
import { createPublicClient, http } from "viem";
import { verifyInputEvidenceRpc } from "../tools/input-evidence";

const usage =
  "bun scripts/input-evidence.ts --rpc <https-url> --archive <revealed-inputs.json>";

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
    if (!key || !["--rpc", "--archive"].includes(key) || !value || options.has(key))
      throw new Error("Invalid arguments.");
    options.set(key, value);
  }
  const rpc = options.get("--rpc");
  const path = options.get("--archive");
  if (!rpc || !path || !["http:", "https:"].includes(new URL(rpc).protocol))
    throw new Error("An archive and HTTP RPC URL are required.");
  const archive = JSON.parse(await readFile(path, "utf8"));
  const client = createPublicClient({ transport: http(rpc, { timeout: 15_000, retryCount: 0 }) });
  console.log(JSON.stringify(await verifyInputEvidenceRpc(client, archive), null, 2));
}

main().catch(() => {
  console.error(
    JSON.stringify({
      status: "unavailable_or_invalid",
      settlementAuthorized: false,
      error:
        "Input evidence could not be verified. Check the archive, finalized block range and RPC connection.",
      usage,
    }),
  );
  process.exitCode = 1;
});
