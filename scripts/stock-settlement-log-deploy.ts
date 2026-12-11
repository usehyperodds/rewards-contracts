import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BaseError,
  concatHex,
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  ExecutionRevertedError,
  getAddress,
  type Hex,
  http,
  isAddress,
  keccak256,
  parseAbi,
  stringToHex,
} from "viem";

const usage = "bun scripts/stock-settlement-log-deploy.ts --publisher <address> [--rpc <url>]";
const help = `Usage: ${usage}

Prints what deploying StockSettlementLog(publisher) would send, from the compiled contract in out/ (run forge
build first). It takes no key and sends no transaction.

  --publisher  The one address that may write records.
  --rpc        Robinhood Chain RPC. When given, the creation is simulated with eth_call. The report adds the
               runtime code hash to compare with the deployed contract, and gas for the deployment and for one
               record (the Dec 10 NVDA settlement, written to the simulated log through a state override).

Exit codes:
  0  Printed.
  2  Invalid arguments, compiled artifact or chain, or the creation or sample record reverts. The reason is on
     stderr.
  3  An RPC read failed. The message on stderr leaves out the RPC URL.`;

const OPTIONS = ["--publisher", "--rpc"];
const CHAIN_ID = 4663;
const RECORD_ABI = parseAbi([
  "function record(uint64 outcome, bytes32 symbol, int256 strike, uint64 priceTime, uint8 side, address feed, uint80 roundId, uint8 verdict)",
]);
// Outcome 65536, "NVDA above 132.76 at Dec 10 21:00 UTC", settled No (side 1); Chainlink agreed (verdict 0).
const SAMPLE = [
  65_536n,
  stringToHex("NVDA", { size: 32 }),
  13_276_000_000n,
  1_796_936_400n,
  1,
  "0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15",
  18_446_744_073_709_554_757n,
  0,
] as const;
// Where the simulated log sits for the record estimate; nothing is deployed there.
const SCRATCH = "0x5e771e0000000000000000000000000000000001";

class ConfigError extends Error {}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(help);
    return;
  }
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!;
    const value = args[i + 1];
    // A stray argument may be a keyed RPC URL, so only flag-shaped text is echoed back.
    if (!OPTIONS.includes(key))
      throw new ConfigError(
        /^--[a-z0-9-]{1,32}$/.test(key)
          ? `Unknown option ${key}.`
          : /^--[a-z0-9-]{1,32}=/.test(key)
            ? `Write ${key.slice(0, key.indexOf("="))} <value>, with a space.`
            : `Argument ${i + 1} is not an option. Each value follows its option.`,
      );
    if (value === undefined || OPTIONS.includes(value)) throw new ConfigError(`${key} needs a value.`);
    if (options.has(key)) throw new ConfigError(`${key} is given twice.`);
    options.set(key, value);
  }
  const given = options.get("--publisher");
  if (!given) throw new ConfigError("--publisher is required.");
  // The publisher can never change, so a mixed-case address must carry a valid checksum.
  if (!isAddress(given, { strict: true }) || /^0x0{40}$/i.test(given))
    throw new ConfigError("--publisher is not a nonzero address with a valid checksum.");
  const publisher = getAddress(given);
  const rpc = options.get("--rpc");
  if (rpc !== undefined && (!URL.canParse(rpc) || !["http:", "https:"].includes(new URL(rpc).protocol)))
    throw new ConfigError("--rpc must be an http or https URL.");

  const artifactPath = join(import.meta.dir, "..", "out", "StockSettlementLog.sol", "StockSettlementLog.json");
  let bytecode: Hex;
  try {
    bytecode = JSON.parse(await readFile(artifactPath, "utf8")).bytecode.object;
  } catch {
    throw new ConfigError("No compiled StockSettlementLog in out/. Run forge build first.");
  }
  const constructorArgs = encodeAbiParameters([{ type: "address" }], [publisher]);
  const initCode = concatHex([bytecode, constructorArgs]);
  const report: Record<string, unknown> = {
    contract: "StockSettlementLog",
    chainId: CHAIN_ID,
    publisher,
    constructorArgs,
    creationCodeHash: keccak256(bytecode),
    initCodeHash: keccak256(initCode),
  };

  if (rpc) {
    const client = createPublicClient({ transport: http(rpc, { timeout: 15_000, retryCount: 2 }) });
    const chainId = await client.getChainId();
    if (chainId !== CHAIN_ID) throw new ConfigError(`The RPC is on chain ${chainId}, not ${CHAIN_ID}.`);
    const block = await client.getBlockNumber();
    let runtime: Hex | undefined;
    try {
      runtime = (await client.call({ data: initCode, blockNumber: block })).data;
    } catch (error) {
      if (reverted(error)) throw new ConfigError("The creation reverts on chain.");
      throw error;
    }
    if (!runtime || runtime === "0x") throw new ConfigError("The creation returned no code.");
    const [deployGas, recordGas] = await Promise.all([
      client.estimateGas({ data: initCode, blockNumber: block }),
      client
        .estimateGas({
          account: publisher,
          to: SCRATCH,
          data: encodeFunctionData({ abi: RECORD_ABI, functionName: "record", args: SAMPLE }),
          stateOverride: [{ address: SCRATCH, code: runtime }],
          blockNumber: block,
        })
        .catch((error: unknown) => {
          if (reverted(error)) throw new ConfigError("The sample record reverts on chain.");
          throw error;
        }),
    ]);
    Object.assign(report, {
      simulatedAtBlock: Number(block),
      runtimeCodeHash: keccak256(runtime),
      deployGas: Number(deployGas),
      recordGas: Number(recordGas),
    });
  }
  console.log(JSON.stringify(report, null, 2));
}

function reverted(error: unknown): boolean {
  return error instanceof BaseError && error.walk((cause) => cause instanceof ExecutionRevertedError) !== null;
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(JSON.stringify({ error: error.message, usage }));
    process.exitCode = 2;
    return;
  }
  // RPC errors repeat the endpoint URL, which can carry an API key.
  console.error(JSON.stringify({ error: "An RPC read failed. Retry, or use another RPC." }));
  process.exitCode = 3;
});
