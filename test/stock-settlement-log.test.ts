import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { concatHex, encodeAbiParameters, getAddress, type Hex, keccak256 } from "viem";

const root = join(import.meta.dir, "..");
const script = join(root, "scripts", "stock-settlement-log-deploy.ts");
const artifact = join(root, "out", "StockSettlementLog.sol", "StockSettlementLog.json");
const PUBLISHER = "0x8dce22f38dd0ff76be4d66df9c554c0db0b25e17";

function run(...args: string[]) {
  const p = Bun.spawnSync([process.execPath, script, ...args], { cwd: root });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

describe("stock settlement log deploy plan", () => {
  test.skipIf(!existsSync(artifact))("prints the deploy plan for the publisher from the compiled contract", () => {
    const r = run("--publisher", PUBLISHER);
    expect(r.code).toBe(0);
    const plan = JSON.parse(r.out);
    const bytecode = JSON.parse(readFileSync(artifact, "utf8")).bytecode.object as Hex;
    const args = encodeAbiParameters([{ type: "address" }], [getAddress(PUBLISHER)]);
    expect(plan).toEqual({
      contract: "StockSettlementLog",
      chainId: 4663,
      publisher: getAddress(PUBLISHER),
      constructorArgs: args,
      creationCodeHash: keccak256(bytecode),
      initCodeHash: keccak256(concatHex([bytecode, args])),
    });
  });

  test("refuses bad arguments with exit code 2 and never echoes a stray value", () => {
    for (const [args, message] of [
      [[], /--publisher is required/],
      [["--publisher", "0x0000000000000000000000000000000000000000"], /not a nonzero address/],
      [["--publisher", "0x1234"], /not a nonzero address/],
      [["--publisher", "0x8dcE22f38dD0fF76BE4d66df9c554c0Db0B25E17"], /valid checksum/],
      [[`--publisher=${PUBLISHER}`], /Write --publisher <value>, with a space/],
      [["--publisher", PUBLISHER, "--rpc", "ftp://example.com"], /must be an http or https URL/],
      [["--publisher"], /needs a value/],
      [["--publisher", PUBLISHER, "--publisher", PUBLISHER], /given twice/],
      [["--chain", "4663"], /Unknown option --chain/],
      [["https://rpc.example/key-in-path"], /is not an option/],
    ] as const) {
      const r = run(...args);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(message);
      expect(r.err).not.toContain("key-in-path");
    }
  });

  test("prints its help wherever --help appears", () => {
    for (const args of [["--help"], ["--publisher", PUBLISHER, "--help"]]) {
      const r = run(...args);
      expect(r.code).toBe(0);
      expect(r.out).toContain("Usage: bun scripts/stock-settlement-log-deploy.ts --publisher <address> [--rpc <url>]");
    }
  });
});
