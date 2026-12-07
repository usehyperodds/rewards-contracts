import { type Address, type Hex, keccak256, type PublicClient, toHex, zeroAddress } from "viem";
import { z } from "zod";
import rewards from "../artifacts/rewards.json";
import {
  custodyAddress as address,
  CustodyConfigError,
  custodyDeployment as deployment,
  custodyHash as hash,
  releaseRuntime,
} from "./custody-release";
import { umaCustodyRuntimes, umaVerifier, verifyUmaCustody } from "./custody-uma";
import feeSplitter from "../artifacts/fee-splitter-runtime.json";

const SENTINEL = "0x0000000000000000000000000000000000000001" as const;
// Safe 1.4.1 release artifacts from @safe-global/safe-contracts.
const SAFE_PROXY_HASH = "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c";
const SAFE_L2_HASH = "0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff";
const firstWeek = z.string().refine((value) => {
  if (!/^[1-9][0-9]{0,19}$/.test(value)) return false;
  const timestamp = BigInt(value);
  return timestamp < 2n ** 64n && (timestamp + 259_200n) % 604_800n === 0n;
}, "First week must be a Monday-aligned uint64 timestamp in decimal seconds.");
const validator = z.strictObject({ address, label: z.string().trim().min(1).max(80) });
const quorum = deployment.extend({
  model: z.literal("validator_quorum"),
  threshold: z.literal(2),
  validators: z
    .tuple([validator, validator, validator])
    .refine(
      (values) => values[0].address < values[1].address && values[1].address < values[2].address,
      "Validator addresses must be distinct and sorted.",
    ),
});

export const custodyManifest = z.strictObject({
  version: z.literal(1),
  chainId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  safe: deployment.extend({ singleton: deployment }),
  splitter: deployment.extend({ hook: address, token: address, feeWallet: address, poolId: hash }),
  lock: z
    .strictObject({
      guard: deployment,
      forwarder: deployment,
      vault: deployment.extend({
        verifier: z.discriminatedUnion("model", [quorum, umaVerifier]),
        policyHash: hash,
        firstWeek,
      }),
    })
    .nullable(),
});

export type CustodyManifest = z.infer<typeof custodyManifest>;

export function quorumRuntime(validators: readonly Address[], policyHash: Hex): Hex {
  if (validators.length !== 3) throw new Error("Expected three quorum validators.");
  return releaseRuntime(rewards.contracts.QuorumRewardVerifier, {
    first: validators[0]!,
    second: validators[1]!,
    third: validators[2]!,
    policyHash,
  });
}

export function custodyRuntimes(manifest: CustodyManifest) {
  const splitter = releaseRuntime(feeSplitter, {
    safe: manifest.safe.address,
    hook: manifest.splitter.hook,
    token: manifest.splitter.token,
    feeWallet: manifest.splitter.feeWallet,
  });
  const lock = manifest.lock;
  if (!lock) return { splitter };
  const verifier =
    lock.vault.verifier.model === "validator_quorum"
      ? quorumRuntime(
          lock.vault.verifier.validators.map((entry) => entry.address),
          lock.vault.policyHash,
        )
      : umaCustodyRuntimes(lock.vault.verifier, lock.vault, manifest.chainId).verifier;
  return {
    splitter,
    verifier,
    guard: releaseRuntime(rewards.contracts.RewardsGuard, {}),
    forwarder: releaseRuntime(rewards.contracts.RewardsForwarder, {
      safe: manifest.safe.address,
      vault: lock.vault.address,
    }),
    vault: releaseRuntime(rewards.contracts.RewardsVault, {
      verifier: lock.vault.verifier.address,
      verifierCodeHash: keccak256(verifier),
      policyHash: lock.vault.policyHash,
      firstWeek: toHex(BigInt(lock.vault.firstWeek)),
    }),
  };
}

const A = { type: "address" } as const;
const U = { type: "uint256" } as const;
export const CUSTODY_ABI = [
  { type: "function", name: "VERSION", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [U] },
  { type: "function", name: "threshold", stateMutability: "view", inputs: [], outputs: [U] },
  {
    type: "function",
    name: "getValidators",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address[3]" }],
  },
  {
    type: "function",
    name: "getOwners",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address[]" }],
  },
  {
    type: "function",
    name: "getModulesPaginated",
    stateMutability: "view",
    inputs: [A, U],
    outputs: [{ type: "address[]" }, A],
  },
  {
    type: "function",
    name: "configOf",
    stateMutability: "view",
    inputs: [{ type: "bytes32" }],
    outputs: [
      {
        type: "tuple",
        components: [
          { name: "token", ...A },
          { name: "quote", ...A },
          { name: "locker", ...A },
          { name: "creator", ...A },
          { name: "contributor", ...A },
          { name: "launchpad", ...A },
          { name: "treasury", ...A },
          { name: "tradeFeeBps", type: "uint96" },
          { name: "creatorFeeBps", type: "uint96" },
          { name: "snipeMaxBps", type: "uint96" },
          { name: "snipeWindow", type: "uint64" },
          { name: "registeredAt", type: "uint64" },
          { name: "launchedAt", type: "uint64" },
          { name: "creatorTaxBps", type: "uint96" },
          { name: "creatorFeeRecipient", ...A },
          { name: "graduationQuote", ...U },
        ],
      },
    ],
  },
  ...["safe", "vault", "hook", "token", "feeWallet", "verifier"].map((name) => ({
    type: "function" as const,
    name,
    stateMutability: "view" as const,
    inputs: [],
    outputs: [A],
  })),
  ...["verifierCodeHash", "policyHash"].map((name) => ({
    type: "function" as const,
    name,
    stateMutability: "view" as const,
    inputs: [],
    outputs: [{ type: "bytes32" }],
  })),
  ...["totalAllocated", "totalPaid", "reserved", "available"].map((name) => ({
    type: "function" as const,
    name,
    stateMutability: "view" as const,
    inputs: [],
    outputs: [U],
  })),
  { type: "function", name: "firstWeek", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
] as const;

const GUARD_SLOT = keccak256(toHex("guard_manager.guard.address"));
const FALLBACK_SLOT = keccak256(toHex("fallback_manager.handler.address"));
const PAGE_SIZE = 50n;
const MAX_PAGES = 256;
type Observed = string | string[] | boolean | null;

export interface CustodyCheck {
  name: string;
  matches: boolean;
  expected: Observed;
  actual: Observed;
}

export interface CustodyReport {
  chainId: number;
  block: { number: string; hash: Hex; timestamp: string };
  custody: "matches_manifest" | "owner_controlled" | "not_verified";
  allocation: "not_verified" | "validator_quorum" | "uma_ccip";
  safeHistory: "not_verified";
  holderOnly: false;
  scope: string;
  safe: {
    address: Address;
    singleton: Address;
    version: string;
    owners: Address[];
    threshold: string;
    guard: Address;
    fallback: Address;
    modules: Address[];
    balanceWei: string;
  };
  balances: { splitterWei: string; vaultWei: string | null };
  settlement:
    | ({
        verifier: Address;
        verifierCodeHash: Hex;
        policyHash: Hex;
        totalAllocatedWei: string;
        totalPaidWei: string;
        reservedWei: string;
        availableWei: string;
      } & (
        | {
            model: "validator_quorum";
            threshold: string;
            validators: { address: Address; label: string | null }[];
            independence: "not_verified";
          }
        | {
            model: "uma_ccip";
            source: Awaited<ReturnType<typeof verifyUmaCustody>>["source"];
            challengeCoverage: "not_verified";
            sourceAuthenticity: "not_verified";
            providerConfiguration: "trusted";
          }
      ))
    | null;
  checks: CustodyCheck[];
}

function storedAddress(value: Hex | undefined): Address {
  if (!value || !/^0x0{24}[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error("Invalid Safe address storage word.");
  }
  return `0x${value.slice(-40).toLowerCase()}`;
}

async function modulesAt(client: PublicClient, safe: Address, blockNumber: bigint): Promise<Address[]> {
  const modules: Address[] = [];
  const seen = new Set<string>();
  let cursor: Address = SENTINEL;
  for (let page = 0; page < MAX_PAGES; page++) {
    const [values, next] = (await client.readContract({
      address: safe,
      abi: CUSTODY_ABI,
      functionName: "getModulesPaginated",
      args: [cursor, PAGE_SIZE],
      blockNumber,
    })) as readonly [readonly Address[], Address];
    if (values.length > Number(PAGE_SIZE)) throw new Error("Invalid Safe module page.");
    for (const value of values) {
      const module = value.toLowerCase() as Address;
      if (module === zeroAddress || module === SENTINEL || seen.has(module)) {
        throw new Error("Invalid Safe module list.");
      }
      seen.add(module);
      modules.push(module);
    }
    if (next.toLowerCase() === SENTINEL) return modules;
    if (values.length === 0 || next.toLowerCase() !== modules.at(-1)) {
      throw new Error("Invalid Safe module cursor.");
    }
    cursor = next;
  }
  throw new Error("Safe module list exceeded the verification limit.");
}

export async function verifyCustody(
  client: PublicClient,
  input: unknown,
  baseClient?: PublicClient,
): Promise<CustodyReport> {
  const manifest = custodyManifest.parse(input);
  if (manifest.lock?.vault.verifier.model === "uma_ccip" && !baseClient)
    throw new CustodyConfigError("An explicit Base client is required for UMA custody verification.");
  const runtimes = custodyRuntimes(manifest);
  const chainId = await client.getChainId();
  if (chainId !== manifest.chainId)
    throw new CustodyConfigError(
      `RPC chain ${chainId} does not match the manifest's chain ${manifest.chainId}.`,
    );
  const block = await client.getBlock({ blockTag: "latest" });
  if (block.number === null || block.hash === null) throw new Error("RPC returned an unmined block.");
  const blockNumber = block.number;
  const checks: CustodyCheck[] = [];
  const check = (name: string, expected: Observed, actual: Observed) => {
    checks.push({ name, matches: JSON.stringify(expected) === JSON.stringify(actual), expected, actual });
  };
  const code = async (name: string, contract: z.infer<typeof deployment>) => {
    const runtime = await client.getCode({ address: contract.address, blockNumber });
    check(name, contract.codeHash, runtime && runtime !== "0x" ? keccak256(runtime) : null);
  };
  const getAddress = async (contract: Address, functionName: string) =>
    (
      (await client.readContract({
        address: contract,
        abi: CUSTODY_ABI,
        functionName,
        blockNumber,
      })) as Address
    ).toLowerCase() as Address;
  const safe = manifest.safe.address;
  const [singleton, guard, fallback, version, owners, threshold, modules, balance, splitterBalance] =
    await Promise.all([
      client.getStorageAt({ address: safe, slot: "0x0", blockNumber }).then(storedAddress),
      client.getStorageAt({ address: safe, slot: GUARD_SLOT, blockNumber }).then(storedAddress),
      client.getStorageAt({ address: safe, slot: FALLBACK_SLOT, blockNumber }).then(storedAddress),
      client.readContract({ address: safe, abi: CUSTODY_ABI, functionName: "VERSION", blockNumber }),
      client.readContract({ address: safe, abi: CUSTODY_ABI, functionName: "getOwners", blockNumber }),
      client.readContract({ address: safe, abi: CUSTODY_ABI, functionName: "getThreshold", blockNumber }),
      modulesAt(client, safe, blockNumber),
      client.getBalance({ address: safe, blockNumber }),
      client.getBalance({ address: manifest.splitter.address, blockNumber }),
      code("safe.runtime", manifest.safe),
      code("safe.singleton.runtime", manifest.safe.singleton),
      code("splitter.runtime", manifest.splitter),
    ]);
  const ownerAddresses = (owners as readonly Address[]).map((owner) => owner.toLowerCase() as Address);
  const thresholdValue = threshold as bigint;
  check("safe.release", SAFE_PROXY_HASH, manifest.safe.codeHash);
  check("safe.singleton.release", SAFE_L2_HASH, manifest.safe.singleton.codeHash);
  check("splitter.release", keccak256(runtimes.splitter), manifest.splitter.codeHash);
  check("safe.singleton", manifest.safe.singleton.address, singleton);
  check("safe.version", "1.4.1", version as string);
  check(
    "safe.owners",
    true,
    thresholdValue > 0n &&
      thresholdValue <= BigInt(ownerAddresses.length) &&
      new Set(ownerAddresses).size === ownerAddresses.length &&
      ownerAddresses.every((owner) => owner !== zeroAddress && owner !== SENTINEL),
  );
  const splitter = manifest.splitter;
  const destinations = await Promise.all(
    (["safe", "hook", "token", "feeWallet"] as const).map(async (name) => {
      const expected = name === "safe" ? safe : splitter[name];
      return { name, expected, actual: await getAddress(splitter.address, name) };
    }),
  );
  for (const destination of destinations)
    check(`splitter.${destination.name}`, destination.expected, destination.actual);
  const pool = (await client.readContract({
    address: splitter.hook,
    abi: CUSTODY_ABI,
    functionName: "configOf",
    args: [splitter.poolId],
    blockNumber,
  })) as { token: Address; creatorFeeRecipient: Address };
  check("hook.token", splitter.token, pool.token.toLowerCase());
  check("hook.recipient", splitter.address, pool.creatorFeeRecipient.toLowerCase());

  let vaultBalance: bigint | null = null;
  let settlement: CustodyReport["settlement"] = null;
  if (manifest.lock) {
    const lock = manifest.lock;
    const vaultRead = (functionName: string) =>
      client.readContract({
        address: lock.vault.address,
        abi: CUSTODY_ABI,
        functionName,
        blockNumber,
      });
    const [
      forwardSafe,
      forwardVault,
      held,
      verifier,
      verifierCodeHash,
      policyHash,
      allocated,
      paid,
      reserved,
      available,
      firstWeek,
    ] = await Promise.all([
      getAddress(lock.forwarder.address, "safe"),
      getAddress(lock.forwarder.address, "vault"),
      client.getBalance({ address: lock.vault.address, blockNumber }),
      getAddress(lock.vault.address, "verifier"),
      vaultRead("verifierCodeHash"),
      vaultRead("policyHash"),
      vaultRead("totalAllocated"),
      vaultRead("totalPaid"),
      vaultRead("reserved"),
      vaultRead("available"),
      vaultRead("firstWeek"),
      code("guard.runtime", lock.guard),
      code("forwarder.runtime", lock.forwarder),
      code("vault.runtime", lock.vault),
      code("verifier.runtime", lock.vault.verifier),
    ]);
    vaultBalance = held;
    check("guard.release", keccak256(runtimes.guard!), lock.guard.codeHash);
    check("forwarder.release", keccak256(runtimes.forwarder!), lock.forwarder.codeHash);
    check("vault.release", keccak256(runtimes.vault!), lock.vault.codeHash);
    check("safe.guard", lock.guard.address, guard);
    check("safe.fallback", zeroAddress, fallback);
    check("safe.modules", [lock.forwarder.address], modules);
    check("forwarder.safe", safe, forwardSafe);
    check("forwarder.vault", lock.vault.address, forwardVault);
    check("vault.verifier", lock.vault.verifier.address, verifier);
    check("vault.verifierCodeHash", lock.vault.verifier.codeHash, verifierCodeHash as Hex);
    check("vault.policyHash", lock.vault.policyHash, policyHash as Hex);
    check("vault.firstWeek", lock.vault.firstWeek, String(firstWeek));
    check(
      "vault.accounting",
      true,
      (allocated as bigint) >= (paid as bigint) &&
        (allocated as bigint) - (paid as bigint) === reserved &&
        (reserved as bigint) + (available as bigint) === held,
    );
    const accounting = {
      verifier,
      verifierCodeHash: verifierCodeHash as Hex,
      policyHash: policyHash as Hex,
      totalAllocatedWei: String(allocated),
      totalPaidWei: String(paid),
      reservedWei: String(reserved),
      availableWei: String(available),
    };
    if (lock.vault.verifier.model === "validator_quorum") {
      const [validators, quorumThreshold, verifierPolicy] = await Promise.all([
        client.readContract({
          address: verifier,
          abi: CUSTODY_ABI,
          functionName: "getValidators",
          blockNumber,
        }),
        client.readContract({ address: verifier, abi: CUSTODY_ABI, functionName: "threshold", blockNumber }),
        client.readContract({ address: verifier, abi: CUSTODY_ABI, functionName: "policyHash", blockNumber }),
      ]);
      const validatorAddresses = (validators as readonly Address[]).map(
        (value) => value.toLowerCase() as Address,
      );
      const expectedValidators = lock.vault.verifier.validators.map((entry) => entry.address);
      check("verifier.validators", expectedValidators, validatorAddresses);
      check("verifier.threshold", "2", String(quorumThreshold));
      check("verifier.policyHash", lock.vault.policyHash, verifierPolicy as Hex);
      check("verifier.release", keccak256(runtimes.verifier!), lock.vault.verifier.codeHash);
      check(
        "verifier.separateFromOwners",
        true,
        validatorAddresses.every(
          (value) => !ownerAddresses.includes(value) && value !== manifest.splitter.feeWallet,
        ),
      );
      settlement = {
        ...accounting,
        model: "validator_quorum",
        threshold: String(quorumThreshold),
        validators: validatorAddresses.map((value) => ({
          address: value,
          label:
            lock.vault.verifier.model === "validator_quorum"
              ? (lock.vault.verifier.validators.find((entry) => entry.address === value)?.label ?? null)
              : null,
        })),
        independence: "not_verified",
      };
    } else {
      const observed = await verifyUmaCustody(
        client,
        baseClient!,
        lock.vault.verifier,
        lock.vault,
        chainId,
        blockNumber,
      );
      checks.push(...observed.checks);
      settlement = {
        ...accounting,
        model: "uma_ccip",
        source: observed.source,
        challengeCoverage: "not_verified",
        sourceAuthenticity: "not_verified",
        providerConfiguration: "trusted",
      };
    }
  } else {
    check("lock.manifest", "complete", null);
  }

  const sameBlock = await client.getBlock({ blockNumber });
  if (sameBlock.hash !== block.hash) throw new Error("Verification block changed during the reads.");
  const safeKnown = checks
    .filter((entry) =>
      [
        "safe.runtime",
        "safe.singleton.runtime",
        "safe.release",
        "safe.singleton.release",
        "safe.singleton",
        "safe.version",
        "safe.owners",
      ].includes(entry.name),
    )
    .every((entry) => entry.matches);
  const custody = checks.every((entry) => entry.matches)
    ? "matches_manifest"
    : safeKnown && guard === zeroAddress
      ? "owner_controlled"
      : "not_verified";
  return {
    chainId,
    block: { number: String(blockNumber), hash: block.hash, timestamp: String(block.timestamp) },
    custody,
    allocation: custody === "matches_manifest" && settlement ? settlement.model : "not_verified",
    safeHistory: "not_verified",
    holderOnly: false,
    scope:
      "Checks release bytecode, current settings, listed modules and fee routing. Does not reconstruct prior Safe delegatecalls or storage history; unlisted enabled module entries are not ruled out. When configured, validators remain trusted for eligibility and amounts; operator independence and input authenticity are not established. UMA settlements require honest challengers and available evidence during the 48-hour window; UMA governance, CCIP provider configuration and publisher availability remain trusted. Code matching does not authenticate source data or prove challenge coverage.",
    safe: {
      address: safe,
      singleton,
      version: version as string,
      owners: ownerAddresses,
      threshold: String(thresholdValue),
      guard,
      fallback,
      modules,
      balanceWei: String(balance),
    },
    balances: {
      splitterWei: String(splitterBalance),
      vaultWei: vaultBalance === null ? null : String(vaultBalance),
    },
    settlement,
    checks: checks.sort((a, b) => a.name.localeCompare(b.name)),
  };
}
