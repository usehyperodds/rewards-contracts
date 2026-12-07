import { type Hex, keccak256, pad, zeroAddress } from "viem";
import { z } from "zod";

export const custodyAddress = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform((value) => value.toLowerCase() as `0x${string}`)
  .refine((value) => value !== zeroAddress && value !== "0x0000000000000000000000000000000000000001");
export const custodyHash = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .transform((value) => value.toLowerCase() as Hex);
export const custodyCodeHash = custodyHash.refine(
  (value) => value !== keccak256("0x") && value !== `0x${"0".repeat(64)}`,
);
export const custodyDeployment = z.strictObject({ address: custodyAddress, codeHash: custodyCodeHash });

/** A manifest, argument or RPC choice that cannot work. Its message names no RPC URL. */
export class CustodyConfigError extends Error {
  override name = "CustodyConfigError";
}

interface RuntimeArtifact {
  deployedBytecode: string;
  immutables: Record<string, { start: number; length: number }[]>;
}

export function releaseRuntime(compiled: RuntimeArtifact, values: Record<string, Hex>): Hex {
  if (Object.keys(compiled.immutables).sort().join() !== Object.keys(values).sort().join())
    throw new Error("Release immutable fields do not match.");
  let runtime = compiled.deployedBytecode;
  for (const [name, ranges] of Object.entries(compiled.immutables)) {
    const value = pad(values[name]!, { size: 32 });
    for (const range of ranges) {
      if (range.length !== 32) throw new Error("Invalid release immutable range.");
      const start = 2 + range.start * 2;
      runtime = runtime.slice(0, start) + value.slice(2) + runtime.slice(start + 64);
    }
  }
  return runtime as Hex;
}
