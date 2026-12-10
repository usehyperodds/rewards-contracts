import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { BaseError, createPublicClient, ExecutionRevertedError, type Hex, http, keccak256 } from "viem";
import { deployPlan, parseAllowlist, StockSwapperConfigError } from "../tools/stock-swapper";

const usage =
  "bun scripts/stock-swapper-deploy.ts --router <address> --allowlist <file.json> [--sha256 <hex>] [--rpc <https-url>]";
const help = `Usage: ${usage}

Prints what deploying StockSwapper(router, tokens) would send, from the compiled contract in out/ (run
forge build first). It takes no key and sends no transaction.

  --router      Uniswap SwapRouter02 on Robinhood Chain.
  --allowlist   JSON list of the stock tokens, sorted by symbol, with checksummed addresses.
  --sha256      Expected sha256 of the allowlist file; the script stops if the file differs.
  --rpc         Robinhood Chain RPC. When given, the creation is simulated with eth_call and the report adds the
                runtime code hash to compare with the deployed contract, plus a gas estimate.

Exit codes:
  0  Printed.
  2  Invalid arguments, allowlist, compiled artifact or chain, or the creation reverts. The reason is on stderr.
  3  An RPC read failed. The message on stderr leaves out the RPC URL.`;

const OPTIONS = ["--router", "--allowlist", "--sha256", "--rpc"];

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
      throw new StockSwapperConfigError(
        /^--[a-z0-9-]{1,32}$/.test(key)
          ? `Unknown option ${key}.`
          : `Argument ${i + 1} is not an option. Each value follows its option.`,
      );
    if (value === undefined || OPTIONS.includes(value)) throw new StockSwapperConfigError(`${key} needs a value.`);
    if (options.has(key)) throw new StockSwapperConfigError(`${key} is given twice.`);
    options.set(key, value);
  }
  const router = options.get("--router");
  const path = options.get("--allowlist");
  if (!router || !path) throw new StockSwapperConfigError("--router and --allowlist are required.");
  const rpc = options.get("--rpc");
  if (rpc !== undefined && (!URL.canParse(rpc) || !["http:", "https:"].includes(new URL(rpc).protocol)))
    throw new StockSwapperConfigError("--rpc must be an http or https URL.");

  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new StockSwapperConfigError(`Cannot read the allowlist: ${(error as Error).message}`);
  }
  const { allowlist, sha256 } = parseAllowlist(text);
  const expected = options.get("--sha256")?.toLowerCase().replace(/^0x/, "");
  if (expected !== undefined && `0x${expected}` !== sha256)
    throw new StockSwapperConfigError(`The allowlist's sha256 is ${sha256}, not 0x${expected}.`);

  const artifactPath = join(import.meta.dir, "..", "out", "StockSwapper.sol", "StockSwapper.json");
  let bytecode: Hex;
  try {
    bytecode = JSON.parse(await readFile(artifactPath, "utf8")).bytecode.object;
  } catch {
    throw new StockSwapperConfigError("No compiled StockSwapper in out/. Run forge build first.");
  }
  const plan = deployPlan(bytecode, router, allowlist);
  const report: Record<string, unknown> = {
    contract: "StockSwapper",
    chainId: allowlist.chainId,
    router: plan.router,
    allowlist: { sha256, scanBlock: allowlist.scanBlock, tokens: plan.tokens.length },
    tokens: allowlist.tokens.map((token) => ({ symbol: token.symbol, address: token.address })),
    constructorArgs: plan.constructorArgs,
    creationCodeHash: plan.creationCodeHash,
    initCodeHash: plan.initCodeHash,
  };

  if (rpc) {
    const client = createPublicClient({ transport: http(rpc, { timeout: 15_000, retryCount: 2 }) });
    const chainId = await client.getChainId();
    if (chainId !== allowlist.chainId)
      throw new StockSwapperConfigError(`The RPC is on chain ${chainId}, not ${allowlist.chainId}.`);
    const block = await client.getBlockNumber();
    // A creation call returns the runtime code the constructor would leave, immutables included.
    let runtime: Hex | undefined;
    try {
      runtime = (await client.call({ data: plan.initCode, blockNumber: block })).data;
    } catch (error) {
      if (error instanceof BaseError && error.walk((cause) => cause instanceof ExecutionRevertedError))
        throw new StockSwapperConfigError(
          "The creation reverts on chain: check the router and that every token has code.",
        );
      throw error;
    }
    if (!runtime || runtime === "0x") throw new StockSwapperConfigError("The creation returned no code.");
    const gas = await client.estimateGas({ data: plan.initCode, blockNumber: block });
    Object.assign(report, { simulatedAtBlock: Number(block), runtimeCodeHash: keccak256(runtime), deployGas: Number(gas) });
  }
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error: unknown) => {
  if (error instanceof StockSwapperConfigError) {
    console.error(JSON.stringify({ error: error.message, usage }));
    process.exitCode = 2;
    return;
  }
  // RPC errors repeat the endpoint URL, which can carry an API key.
  console.error(JSON.stringify({ error: "An RPC read failed. Retry, or use another RPC." }));
  process.exitCode = 3;
});
