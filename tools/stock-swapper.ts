import { createHash } from "node:crypto";
import { type Address, concatHex, encodeAbiParameters, getAddress, type Hex, isAddress, keccak256 } from "viem";
import { z } from "zod";

export const ROBINHOOD_WETH = "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73";

/** An allowlist, router or RPC that cannot produce a valid deployment. Its message names no RPC URL. */
export class StockSwapperConfigError extends Error {
  override name = "StockSwapperConfigError";
}

const allowlistSchema = z.strictObject({
  chainId: z.literal(4663),
  source: z.string().url(),
  scanBlock: z.number().int().positive(),
  rule: z.string().min(1),
  tokens: z
    .array(
      z.strictObject({
        symbol: z.string().regex(/^[A-Z0-9.-]{1,16}$/),
        // Checksummed, so a typo in a hand-edited list fails instead of naming another contract.
        address: z.string().refine((value) => isAddress(value, { strict: true }) && value === getAddress(value), {
          message: "must be an EIP-55 checksummed address",
        }),
      }),
    )
    .min(1),
});

export type StockAllowlist = z.infer<typeof allowlistSchema>;

export interface StockAllowlistFile {
  allowlist: StockAllowlist;
  sha256: Hex;
}

export function parseAllowlist(text: string): StockAllowlistFile {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new StockSwapperConfigError(`The allowlist is not valid JSON: ${(error as Error).message}`);
  }
  const parsed = allowlistSchema.safeParse(json);
  if (!parsed.success)
    throw new StockSwapperConfigError(
      `The allowlist is malformed: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  const { tokens } = parsed.data;
  const seen = new Set<string>();
  tokens.forEach((token, i) => {
    if (i > 0 && tokens[i - 1]!.symbol >= token.symbol)
      throw new StockSwapperConfigError(`tokens.${i}: ${token.symbol} is out of order or repeated; sort by symbol.`);
    const key = token.address.toLowerCase();
    if (seen.has(key)) throw new StockSwapperConfigError(`tokens.${i}: ${token.address} is listed twice.`);
    if (key === ROBINHOOD_WETH.toLowerCase()) throw new StockSwapperConfigError(`tokens.${i}: WETH is not a stock.`);
    seen.add(key);
  });
  return { allowlist: parsed.data, sha256: `0x${createHash("sha256").update(text).digest("hex")}` };
}

export interface DeployPlan {
  router: Address;
  tokens: Address[];
  constructorArgs: Hex;
  creationCodeHash: Hex;
  initCode: Hex;
  initCodeHash: Hex;
}

/** The exact creation transaction data for `StockSwapper(router, tokens)`, in the allowlist's order. */
export function deployPlan(bytecode: Hex, router: string, allowlist: StockAllowlist): DeployPlan {
  if (!/^0x(?:[0-9a-f]{2})+$/i.test(bytecode)) throw new StockSwapperConfigError("The compiled bytecode is empty.");
  if (!isAddress(router, { strict: false })) throw new StockSwapperConfigError("--router is not an address.");
  const tokens = allowlist.tokens.map((token) => getAddress(token.address));
  const constructorArgs = encodeAbiParameters(
    [{ type: "address" }, { type: "address[]" }],
    [getAddress(router), tokens],
  );
  const initCode = concatHex([bytecode, constructorArgs]);
  return {
    router: getAddress(router),
    tokens,
    constructorArgs,
    creationCodeHash: keccak256(bytecode),
    initCode,
    initCodeHash: keccak256(initCode),
  };
}
