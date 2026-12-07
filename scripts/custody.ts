import { readFile } from "node:fs/promises";
import { createPublicClient, http } from "viem";
import { custodyManifest, verifyCustody } from "../tools/custody";
import { CustodyConfigError } from "../tools/custody-release";
import { BASE_CUSTODY_LAG, recentCustodyClient } from "../tools/custody-status";

const usage =
  "bun scripts/custody.ts --rpc <https-url> --manifest <release.json> [--base-rpc <https-url>] (--base-rpc is required when the manifest's verifier model is uma_ccip; --help lists exit codes)";
const help = `Usage: bun scripts/custody.ts --rpc <https-url> --manifest <release.json> [--base-rpc <https-url>]

  --rpc        Robinhood Chain RPC.
  --manifest   Custody manifest, such as deployments/robinhood-current.json.
  --base-rpc   Base RPC. Required when the manifest's settlement verifier model is uma_ccip,
               as it is in robinhood-current.json.

Exit codes:
  0  Custody matches the manifest.
  1  The check completed and custody does not match the manifest (for example owner_controlled).
     The JSON report is on stdout.
  2  Invalid arguments, manifest or RPC chain. The reason is on stderr.
  3  The check could not complete: an RPC read failed or the chain changed during the reads.
     The message on stderr leaves out the RPC URL and provider text.`;

const OPTIONS = ["--rpc", "--manifest", "--base-rpc"];

function httpUrl(flag: string, value: string | undefined) {
  if (value === undefined) return undefined;
  if (!URL.canParse(value) || !["http:", "https:"].includes(new URL(value).protocol))
    throw new CustodyConfigError(`${flag} must be an http or https URL.`);
  return value;
}

async function loadManifest(path: string) {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new CustodyConfigError(`Cannot read the manifest: ${(error as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new CustodyConfigError(`The manifest is not valid JSON: ${(error as Error).message}`);
  }
  const parsed = custodyManifest.safeParse(json);
  if (!parsed.success)
    throw new CustodyConfigError(
      `The manifest is not a custody manifest: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  return parsed.data;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(help);
    return;
  }
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!;
    const value = args[i + 1];
    // A stray argument may be a keyed RPC URL, so only flag-shaped text is echoed back.
    if (!OPTIONS.includes(key))
      throw new CustodyConfigError(
        /^--[a-z-]{1,32}$/.test(key)
          ? `Unknown option ${key}.`
          : `Argument ${i + 1} is not an option. Each value follows its option.`,
      );
    if (value === undefined || OPTIONS.includes(value)) throw new CustodyConfigError(`${key} needs a value.`);
    if (options.has(key)) throw new CustodyConfigError(`${key} is given twice.`);
    options.set(key, value);
  }
  const rpc = httpUrl("--rpc", options.get("--rpc"));
  const path = options.get("--manifest");
  if (!rpc || !path) throw new CustodyConfigError("--rpc and --manifest are required.");
  const baseRpc = httpUrl("--base-rpc", options.get("--base-rpc"));
  const manifest = await loadManifest(path);
  if (manifest.lock?.vault.verifier.model === "uma_ccip" && !baseRpc)
    throw new CustodyConfigError(
      "--base-rpc is required: this manifest's settlement verifier is uma_ccip, which is checked on Base.",
    );
  const transport = { timeout: 15_000, retryCount: 2 };
  const client = await recentCustodyClient(createPublicClient({ transport: http(rpc, transport) }));
  const base = baseRpc
    ? await recentCustodyClient(createPublicClient({ transport: http(baseRpc, transport) }), BASE_CUSTODY_LAG)
    : undefined;
  const report = await verifyCustody(client, manifest, base);
  console.log(JSON.stringify(report, null, 2));
  if (report.custody !== "matches_manifest") process.exitCode = 1;
}

main().catch((error: unknown) => {
  if (error instanceof CustodyConfigError) {
    console.error(JSON.stringify({ error: error.message, usage }));
    process.exitCode = 2;
    return;
  }
  // RPC errors repeat the endpoint URL, which can carry an API key.
  console.error(
    JSON.stringify({
      error:
        "Custody could not be verified: an RPC read failed or the chain changed during the reads. Retry, or use another RPC.",
    }),
  );
  process.exitCode = 3;
});
