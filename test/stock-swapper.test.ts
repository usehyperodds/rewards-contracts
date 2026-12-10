import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeAbiParameters, getAddress, type Hex, keccak256 } from "viem";
import { deployPlan, parseAllowlist, ROBINHOOD_WETH, StockSwapperConfigError } from "../tools/stock-swapper";

const ROUTER = "0xcaf681a66d020601342297493863e78c959e5cb2";
const NVDA = getAddress("0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec");
const SPY = getAddress("0x117cc2133c37b721f49de2a7a74833232b3b4c0c");

function list(tokens: { symbol: string; address: string }[], extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    chainId: 4663,
    source: "https://api.robinhood.com/rhj/assets",
    scanBlock: 134748302,
    rule: "test list",
    tokens,
    ...extra,
  });
}

function refused(text: string, message: RegExp) {
  expect(() => parseAllowlist(text)).toThrow(StockSwapperConfigError);
  expect(() => parseAllowlist(text)).toThrow(message);
}

describe("stock swapper allowlist", () => {
  test("accepts a sorted, checksummed list and hashes the exact bytes", () => {
    const text = list([
      { symbol: "NVDA", address: NVDA },
      { symbol: "SPY", address: SPY },
    ]);
    const { allowlist, sha256 } = parseAllowlist(text);
    expect(allowlist.tokens.map((token) => token.symbol)).toEqual(["NVDA", "SPY"]);
    expect(sha256).toBe(`0x${createHash("sha256").update(text).digest("hex")}`);
    expect(parseAllowlist(`${text}\n`).sha256).not.toBe(sha256);
  });

  test("refuses lists that would deploy the wrong set", () => {
    refused(list([]), /tokens/);
    refused(list([{ symbol: "NVDA", address: NVDA.toLowerCase() }]), /checksummed/);
    refused(list([{ symbol: "WETH", address: ROBINHOOD_WETH }]), /WETH is not a stock/);
    refused(
      list([
        { symbol: "SPY", address: SPY },
        { symbol: "NVDA", address: NVDA },
      ]),
      /out of order/,
    );
    refused(
      list([
        { symbol: "NVDA", address: NVDA },
        { symbol: "NVDA", address: SPY },
      ]),
      /out of order or repeated/,
    );
    refused(
      list([
        { symbol: "NVDA", address: NVDA },
        { symbol: "NVDX", address: NVDA },
      ]),
      /listed twice/,
    );
    refused(list([{ symbol: "NVDA", address: NVDA }], { chainId: 1 }), /chainId/);
    refused(list([{ symbol: "NVDA", address: NVDA }], { admin: SPY }), /malformed/);
    refused("{", /not valid JSON/);
  });
});

describe("stock swapper deploy plan", () => {
  const { allowlist } = parseAllowlist(
    list([
      { symbol: "NVDA", address: NVDA },
      { symbol: "SPY", address: SPY },
    ]),
  );

  test("encodes the router and the tokens in list order after the creation code", () => {
    const plan = deployPlan("0x6080", ROUTER, allowlist);
    const [router, tokens] = decodeAbiParameters([{ type: "address" }, { type: "address[]" }], plan.constructorArgs);
    expect(router).toBe(getAddress(ROUTER));
    expect(tokens).toEqual([NVDA, SPY]);
    expect(plan.initCode).toBe(`0x6080${plan.constructorArgs.slice(2)}`);
    expect(plan.creationCodeHash).toBe(keccak256("0x6080"));
    expect(plan.initCodeHash).toBe(keccak256(plan.initCode));
  });

  test("refuses a bad router or empty bytecode", () => {
    expect(() => deployPlan("0x6080", "0x1234", allowlist)).toThrow(/--router/);
    expect(() => deployPlan("0x", ROUTER, allowlist)).toThrow(/bytecode/);
  });

  const artifact = join(import.meta.dir, "..", "out", "StockSwapper.sol", "StockSwapper.json");
  test.skipIf(!existsSync(artifact))("uses the compiled StockSwapper creation code", () => {
    const bytecode = JSON.parse(readFileSync(artifact, "utf8")).bytecode.object as Hex;
    const plan = deployPlan(bytecode, ROUTER, allowlist);
    expect(plan.initCode.startsWith(bytecode)).toBe(true);
    expect(plan.initCode.length).toBe(bytecode.length + plan.constructorArgs.length - 2);
  });
});
