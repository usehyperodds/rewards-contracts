import { open } from "node:fs/promises";
import { type Address, createPublicClient, type Hex, http } from "viem";
import { MAX_ASSERTION_ARCHIVE_BYTES, reviewOptimisticAssertion } from "../tools/optimistic-review";

const usage =
  "bun scripts/assertion.ts --rpc <base-http-url> --relay <address> --assertion <bytes32> --policy-hash <independently-trusted-bytes32> --from-block <number> --archive <local-archive.json>";

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const keys = ["--rpc", "--relay", "--assertion", "--policy-hash", "--from-block", "--archive"];
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key || !keys.includes(key) || !value || options.has(key)) throw new Error("Invalid arguments.");
    options.set(key, value);
  }
  if (keys.some((key) => !options.has(key))) throw new Error("Every argument is required.");
  const rpc = options.get("--rpc")!;
  const relay = options.get("--relay")!;
  const assertionId = options.get("--assertion")!;
  const expectedPolicyHash = options.get("--policy-hash")!;
  const from = options.get("--from-block")!;
  if (
    !["http:", "https:"].includes(new URL(rpc).protocol) ||
    !/^0x[0-9a-fA-F]{40}$/.test(relay) ||
    !/^0x[0-9a-fA-F]{64}$/.test(assertionId) ||
    !/^0x[0-9a-fA-F]{64}$/.test(expectedPolicyHash) ||
    !/^(0|[1-9][0-9]*)$/.test(from)
  ) {
    throw new Error("Invalid RPC, addresses, hashes or block number.");
  }
  const file = await open(options.get("--archive")!, "r");
  let bytes: Buffer;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_ASSERTION_ARCHIVE_BYTES)
      throw new Error("A nonempty regular file of at most 64 MiB is required.");
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new Error("The local archive changed while reading.");
    bytes = buffer.subarray(0, length);
  } finally {
    await file.close();
  }
  const client = createPublicClient({ transport: http(rpc, { timeout: 15_000, retryCount: 0 }) });
  const report = await reviewOptimisticAssertion(
    client,
    {
      relay: relay as Address,
      assertionId: assertionId as Hex,
      expectedPolicyHash: expectedPolicyHash as Hex,
      fromBlock: BigInt(from),
    },
    bytes,
  );
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== "review_required") process.exitCode = 1;
}

main().catch(() => {
  console.error(
    JSON.stringify({
      status: "unavailable_or_invalid",
      safeToApprove: false,
      sourceAuthenticity: "not_verified",
      error:
        "The assertion could not be reviewed. Check the explicit arguments, local archive and Base RPC. Human review of the claim and dispute deadline is still required.",
      usage,
    }),
  );
  process.exitCode = 1;
});
