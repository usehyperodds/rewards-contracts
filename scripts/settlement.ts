import { readFile } from "node:fs/promises";
import type { Hex } from "viem";
import { compareSettlementProposal, recomputeSettlement } from "../tools/settlement";

const usage =
  "bun scripts/settlement.ts --bundle <bundle.json> --policy-hash <0xhash> [--proposal <proposal.json>]";

async function readJson(filename: string, label: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(filename, "utf8"));
  } catch {
    throw new Error(`The ${label} file could not be read as JSON.`);
  }
}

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
    if (!key || !["--bundle", "--policy-hash", "--proposal"].includes(key) || !value || options.has(key)) {
      throw new Error("Invalid arguments.");
    }
    options.set(key, value);
  }
  const filename = options.get("--bundle");
  const expectedPolicyHash = options.get("--policy-hash");
  if (!filename || !expectedPolicyHash)
    throw new Error("A bundle and independently obtained policy hash are required.");
  const review = recomputeSettlement(await readJson(filename, "bundle"), expectedPolicyHash as Hex);
  const proposed = options.get("--proposal");
  const comparison = proposed
    ? compareSettlementProposal(review, await readJson(proposed, "proposal"))
    : null;
  console.log(JSON.stringify({ ...review, comparison }, null, 2));
  if (comparison && !comparison.matches) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(
    JSON.stringify({
      error: error instanceof Error ? error.message : "Settlement calculation failed.",
      usage,
    }),
  );
  process.exitCode = 1;
});
