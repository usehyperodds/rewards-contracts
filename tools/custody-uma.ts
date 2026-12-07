import { type Abi, type Address, type Hex, keccak256, type PublicClient, toHex } from "viem";
import { z } from "zod";
import rewards from "../artifacts/rewards.json";
import type { CustodyCheck } from "./custody";
import {
  custodyAddress as address,
  CustodyConfigError,
  custodyCodeHash as commitment,
  custodyDeployment as deployment,
  releaseRuntime,
} from "./custody-release";

export const UMA_CUSTODY_SERVICES = {
  baseChainId: 8453,
  destinationChainId: 4663,
  baseSelector: "15971525489660198786",
  destinationSelector: "6180753054346818345",
  oracle: "0x2abf1bd76655de80edb3086114315eec75af500c",
  currency: "0x4200000000000000000000000000000000000006",
  baseRouter: "0x881e3a65b4d4a04dd529061dd0071cf975f58bcd",
  destinationRouter: "0x06fc836cf9839b1cd891c440a0a45242da6ae1c9",
  liveness: "172800",
} as const;
const unsigned = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .max(78)
  .refine((value) => BigInt(value) < 2n ** 256n);
const uint64 = unsigned.refine((value) => BigInt(value) > 0n && BigInt(value) < 2n ** 64n);
export const umaVerifier = deployment.extend({
  model: z.literal("uma_ccip"),
  router: deployment,
  source: z.strictObject({
    chainId: z.literal(8453),
    selector: uint64,
    inputLog: deployment.extend({ publisher: address }),
    relay: deployment.extend({
      oracle: deployment,
      currency: deployment,
      router: deployment,
      destinationSelector: uint64,
      rulesHash: commitment,
      rulesUri: z
        .string()
        .max(512)
        .regex(/^(?:https:\/\/|ipfs:\/\/)[A-Za-z0-9][A-Za-z0-9.-]*(?:\/[A-Za-z0-9._~/?&=-]*)?$/),
      liveness: uint64,
      minimumBondWei: unsigned,
      gasLimit: z.number().int().positive().max(0xffffffff),
    }),
  }),
});
export type UmaVerifier = z.infer<typeof umaVerifier>;
type Vault = { address: Address; policyHash: Hex; firstWeek: string };

function relayValues(verifier: UmaVerifier, vault: Vault, chainId: number) {
  const { source } = verifier;
  const relay = source.relay;
  return {
    oracle: relay.oracle.address,
    currency: relay.currency.address,
    inputLog: source.inputLog.address,
    router: relay.router.address,
    sourceChainId: toHex(source.chainId),
    destinationSelector: toHex(BigInt(relay.destinationSelector)),
    destinationChainId: toHex(chainId),
    destinationVerifier: verifier.address,
    vault: vault.address,
    policyHash: vault.policyHash,
    rulesHash: relay.rulesHash,
    liveness: toHex(BigInt(relay.liveness)),
    minimumBond: toHex(BigInt(relay.minimumBondWei)),
    gasLimit: toHex(relay.gasLimit),
  };
}

export function umaCustodyRuntimes(verifier: UmaVerifier, vault: Vault, chainId: number) {
  return {
    verifier: releaseRuntime(rewards.contracts.CcipRewardVerifier, {
      router: verifier.router.address,
      sourceSelector: toHex(BigInt(verifier.source.selector)),
      sourceRelay: verifier.source.relay.address,
      destinationChainId: toHex(chainId),
      vault: vault.address,
      policyHash: vault.policyHash,
    }),
    relay: releaseRuntime(rewards.contracts.OptimisticRewardRelay, relayValues(verifier, vault, chainId)),
    inputLog: releaseRuntime(rewards.contracts.RewardInputLog, {
      publisher: verifier.source.inputLog.publisher,
      policyHash: vault.policyHash,
      firstWeek: toHex(BigInt(vault.firstWeek)),
      chainId: toHex(verifier.source.chainId),
    }),
  };
}

export async function verifyUmaCustody(
  destination: PublicClient,
  base: PublicClient,
  verifier: UmaVerifier,
  vault: Vault,
  chainId: number,
  destinationBlock: bigint,
) {
  const source = verifier.source;
  const baseChainId = await base.getChainId();
  if (baseChainId !== source.chainId)
    throw new CustodyConfigError(
      `Base RPC chain ${baseChainId} does not match the manifest's source chain ${source.chainId}.`,
    );
  const block = await base.getBlock({ blockTag: "latest" });
  if (block.number === null || block.hash === null) throw new Error("Base RPC returned an unmined block.");
  const sourceBlock = block.number;
  const checks: CustodyCheck[] = [];
  const check = (name: string, expected: string, actual: string | null) =>
    checks.push({ name, matches: expected === actual, expected, actual });
  const runtime = umaCustodyRuntimes(verifier, vault, chainId);
  const code = async (
    client: PublicClient,
    blockNumber: bigint,
    name: string,
    contract: z.infer<typeof deployment>,
  ) => {
    const bytes = await client.getCode({ address: contract.address, blockNumber });
    check(`${name}.runtime`, contract.codeHash, bytes && bytes !== "0x" ? keccak256(bytes) : null);
  };
  const getters = async (
    client: PublicClient,
    blockNumber: bigint,
    at: Address,
    abi: Abi,
    prefix: string,
    values: Record<string, string>,
  ) => {
    await Promise.all(
      Object.entries(values).map(async ([name, expected]) => {
        const value = await client.readContract({ address: at, abi, functionName: name, blockNumber });
        const actual = String(value);
        check(`${prefix}.${name}`, expected, actual.startsWith("0x") ? actual.toLowerCase() : actual);
      }),
    );
  };
  const services = UMA_CUSTODY_SERVICES;
  check("source.chain", String(services.baseChainId), String(source.chainId));
  check("verifier.destinationChain", String(services.destinationChainId), String(chainId));
  check("verifier.router.service", services.destinationRouter, verifier.router.address);
  check("verifier.sourceSelector.service", services.baseSelector, source.selector);
  check("source.relay.oracle.service", services.oracle, source.relay.oracle.address);
  check("source.relay.currency.service", services.currency, source.relay.currency.address);
  check("source.relay.router.service", services.baseRouter, source.relay.router.address);
  check(
    "source.relay.destinationSelector.service",
    services.destinationSelector,
    source.relay.destinationSelector,
  );
  check("source.relay.liveness.service", services.liveness, source.relay.liveness);
  check("source.relay.release", keccak256(runtime.relay), source.relay.codeHash);
  check("source.inputLog.release", keccak256(runtime.inputLog), source.inputLog.codeHash);
  check("verifier.release", keccak256(runtime.verifier), verifier.codeHash);
  await Promise.all([
    code(destination, destinationBlock, "verifier.router", verifier.router),
    code(base, sourceBlock, "source.relay", source.relay),
    code(base, sourceBlock, "source.inputLog", source.inputLog),
    code(base, sourceBlock, "source.oracle", source.relay.oracle),
    code(base, sourceBlock, "source.currency", source.relay.currency),
    code(base, sourceBlock, "source.router", source.relay.router),
    getters(
      destination,
      destinationBlock,
      verifier.address,
      rewards.contracts.CcipRewardVerifier.abi as Abi,
      "verifier",
      {
        router: verifier.router.address,
        sourceSelector: source.selector,
        sourceRelay: source.relay.address,
        destinationChainId: String(chainId),
        vault: vault.address,
        policyHash: vault.policyHash,
      },
    ),
    getters(
      base,
      sourceBlock,
      source.inputLog.address,
      rewards.contracts.RewardInputLog.abi as Abi,
      "source.inputLog",
      {
        publisher: source.inputLog.publisher,
        policyHash: vault.policyHash,
        firstWeek: vault.firstWeek,
        chainId: String(source.chainId),
      },
    ),
    getters(
      base,
      sourceBlock,
      source.relay.address,
      rewards.contracts.OptimisticRewardRelay.abi as Abi,
      "source.relay",
      {
        oracle: source.relay.oracle.address,
        currency: source.relay.currency.address,
        inputLog: source.inputLog.address,
        router: source.relay.router.address,
        sourceChainId: String(source.chainId),
        destinationSelector: source.relay.destinationSelector,
        destinationChainId: String(chainId),
        destinationVerifier: verifier.address,
        vault: vault.address,
        policyHash: vault.policyHash,
        rulesHash: source.relay.rulesHash,
        rulesUri: source.relay.rulesUri,
        liveness: source.relay.liveness,
        minimumBond: source.relay.minimumBondWei,
        gasLimit: String(source.relay.gasLimit),
        IDENTIFIER: `0x${Buffer.from("ASSERT_TRUTH2").toString("hex").padEnd(64, "0")}`,
      },
    ),
  ]);
  if ((await base.getBlock({ blockNumber: sourceBlock })).hash !== block.hash)
    throw new Error("Base verification block changed during the reads.");
  return {
    checks,
    source: {
      chainId: source.chainId,
      block: { number: String(sourceBlock), hash: block.hash, timestamp: String(block.timestamp) },
      relay: source.relay.address,
      inputLog: source.inputLog.address,
      publisher: source.inputLog.publisher,
      oracle: source.relay.oracle.address,
      currency: source.relay.currency.address,
      rulesHash: source.relay.rulesHash,
      rulesUri: source.relay.rulesUri,
      liveness: source.relay.liveness,
      minimumBondWei: source.relay.minimumBondWei,
    },
  };
}
