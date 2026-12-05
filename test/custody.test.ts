import { describe, expect, test } from "bun:test";
import {
  type Abi,
  type Address,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  type Hex,
  keccak256,
  pad,
  toHex,
  zeroAddress,
} from "viem";
import {
  CUSTODY_ABI,
  type CustodyManifest,
  custodyManifest,
  custodyRuntimes,
  quorumRuntime,
  verifyCustody,
} from "../tools/custody";
import safeRelease from "./fixtures/safe-1.4.1.json";

const addr = (n: number) => pad(toHex(n), { size: 20 });
const CODE = "0x60006000f3";
const CODE_HASH = keccak256(CODE);
const BLOCK = 123n;
const BLOCK_HASH = pad("0x1234", { size: 32 });
const SENTINEL = addr(1);
const GUARD_SLOT = keccak256(toHex("guard_manager.guard.address"));
const FALLBACK_SLOT = keccak256(toHex("fallback_manager.handler.address"));

function manifest(): CustodyManifest {
  const expected: CustodyManifest = {
    version: 1,
    chainId: 4663,
    safe: {
      address: addr(10),
      codeHash: keccak256(safeRelease.SafeProxy as Hex),
      singleton: { address: addr(11), codeHash: keccak256(safeRelease.SafeL2 as Hex) },
    },
    splitter: {
      address: addr(12),
      codeHash: CODE_HASH,
      hook: addr(13),
      token: addr(14),
      feeWallet: addr(15),
      poolId: pad("0x04", { size: 32 }),
    },
    lock: {
      guard: { address: addr(16), codeHash: CODE_HASH },
      forwarder: { address: addr(17), codeHash: CODE_HASH },
      vault: {
        address: addr(18),
        codeHash: CODE_HASH,
        verifier: {
          address: addr(19),
          codeHash: keccak256(quorumRuntime([addr(31), addr(32), addr(33)], pad("0x05", { size: 32 }))),
          model: "validator_quorum",
          threshold: 2,
          validators: [
            { address: addr(31), label: "Operator A" },
            { address: addr(32), label: "Operator B" },
            { address: addr(33), label: "Operator C" },
          ],
        },
        policyHash: pad("0x05", { size: 32 }),
        firstWeek: "345600",
      },
    },
  };
  const runtime = custodyRuntimes(expected);
  expected.splitter.codeHash = keccak256(runtime.splitter);
  expected.lock!.guard.codeHash = keccak256(runtime.guard!);
  expected.lock!.forwarder.codeHash = keccak256(runtime.forwarder!);
  expected.lock!.vault.codeHash = keccak256(runtime.vault!);
  return expected;
}

function fixture() {
  const expected = manifest();
  const lock = expected.lock!;
  const runtime = custodyRuntimes(expected);
  const state = {
    chainId: expected.chainId,
    guard: lock.guard.address,
    fallback: zeroAddress as Address,
    singleton: expected.safe.singleton.address,
    modules: [lock.forwarder.address],
    version: "1.4.1",
    threshold: 2n,
    owners: [addr(21), addr(22), addr(23)],
    forwardVault: lock.vault.address,
    verifier: lock.vault.verifier.address,
    verifierCodeHash: lock.vault.verifier.codeHash,
    validators: lock.vault.verifier.validators.map((entry) => entry.address),
    quorumThreshold: 2n,
    verifierPolicy: lock.vault.policyHash,
    firstWeek: BigInt(lock.vault.firstWeek),
    allocated: 400n,
    paid: 100n,
    reserved: 300n,
    available: 700n,
    recipient: expected.splitter.address,
    code: new Map<Address, Hex>([
      [expected.safe.address, safeRelease.SafeProxy as Hex],
      [expected.safe.singleton.address, safeRelease.SafeL2 as Hex],
      [expected.splitter.address, runtime.splitter],
      [lock.guard.address, runtime.guard!],
      [lock.forwarder.address, runtime.forwarder!],
      [lock.vault.address, runtime.vault!],
      [lock.vault.verifier.address, runtime.verifier!],
    ]),
    reorg: false,
    badModuleCursor: false,
    badStorage: false,
  };
  const reads: { method: string; block: unknown }[] = [];
  let modulePages = 0;
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method, params }) {
          const values = (params ?? []) as unknown[];
          if (method === "eth_chainId") return toHex(state.chainId);
          if (method === "eth_getBlockByNumber") {
            return {
              number: toHex(BLOCK),
              hash: state.reorg && values[0] !== "latest" ? pad("0x9999", { size: 32 }) : BLOCK_HASH,
              timestamp: toHex(1_800_000_000),
              gasLimit: "0x0",
              gasUsed: "0x0",
              difficulty: "0x0",
              size: "0x0",
              transactions: [],
            };
          }
          const at = typeof values[0] === "string" ? (values[0].toLowerCase() as Address) : zeroAddress;
          if (method === "eth_getCode") {
            reads.push({ method, block: values[1] });
            return state.code.get(at) ?? CODE;
          }
          if (method === "eth_getBalance") {
            reads.push({ method, block: values[1] });
            return toHex(at === lock.vault.address ? 1000n : 50n);
          }
          if (method === "eth_getStorageAt") {
            reads.push({ method, block: values[2] });
            if (state.badStorage) return "0x";
            const value =
              values[1] === GUARD_SLOT
                ? state.guard
                : values[1] === FALLBACK_SLOT
                  ? state.fallback
                  : state.singleton;
            return pad(value, { size: 32 });
          }
          if (method !== "eth_call") throw new Error("Unexpected RPC method.");
          reads.push({ method, block: values[1] });
          const call = values[0] as { to: Address; data: Hex };
          const { functionName, args } = decodeFunctionData({ abi: CUSTODY_ABI, data: call.data });
          let result: unknown;
          switch (functionName) {
            case "VERSION":
              result = state.version;
              break;
            case "getThreshold":
              result = state.threshold;
              break;
            case "threshold":
              result = state.quorumThreshold;
              break;
            case "getValidators":
              result = state.validators;
              break;
            case "getOwners":
              result = state.owners;
              break;
            case "getModulesPaginated": {
              modulePages++;
              const [cursor, size] = args as readonly [Address, bigint];
              const start =
                cursor === SENTINEL ? 0 : state.modules.indexOf(cursor.toLowerCase() as Address) + 1;
              const page = state.modules.slice(start, start + Number(size));
              result = [
                page,
                state.badModuleCursor
                  ? addr(999)
                  : start + page.length < state.modules.length
                    ? page.at(-1)!
                    : SENTINEL,
              ];
              break;
            }
            case "safe":
              result = expected.safe.address;
              break;
            case "vault":
              result = state.forwardVault;
              break;
            case "hook":
              result = expected.splitter.hook;
              break;
            case "token":
              result = expected.splitter.token;
              break;
            case "feeWallet":
              result = expected.splitter.feeWallet;
              break;
            case "verifier":
              result = state.verifier;
              break;
            case "verifierCodeHash":
              result = state.verifierCodeHash;
              break;
            case "policyHash":
              result =
                call.to.toLowerCase() === state.verifier ? state.verifierPolicy : lock.vault.policyHash;
              break;
            case "totalAllocated":
              result = state.allocated;
              break;
            case "firstWeek":
              result = state.firstWeek;
              break;
            case "totalPaid":
              result = state.paid;
              break;
            case "reserved":
              result = state.reserved;
              break;
            case "available":
              result = state.available;
              break;
            case "configOf":
              result = {
                token: expected.splitter.token,
                quote: zeroAddress,
                locker: zeroAddress,
                creator: zeroAddress,
                contributor: zeroAddress,
                launchpad: zeroAddress,
                treasury: zeroAddress,
                tradeFeeBps: 0n,
                creatorFeeBps: 0n,
                snipeMaxBps: 0n,
                snipeWindow: 0n,
                registeredAt: 0n,
                launchedAt: 0n,
                creatorTaxBps: 0n,
                creatorFeeRecipient: state.recipient,
                graduationQuote: 0n,
              };
              break;
            default:
              throw new Error("Unexpected contract read.");
          }
          return encodeFunctionResult({ abi: CUSTODY_ABI as Abi, functionName, result });
        },
      },
      { retryCount: 0 },
    ),
  });
  return { client, expected, state, reads, modulePages: () => modulePages };
}

describe("public custody verification", () => {
  test("pins all contract, storage, code and balance reads to one block", async () => {
    const f = fixture();
    const report = await verifyCustody(f.client, f.expected);
    expect(report.custody).toBe("matches_manifest");
    expect(report.block).toMatchObject({ number: "123", hash: BLOCK_HASH });
    expect(f.reads.length).toBeGreaterThan(20);
    expect(f.reads.every((read) => read.block === "0x7b")).toBe(true);
    expect(report.allocation).toBe("validator_quorum");
    expect(report.holderOnly).toBe(false);
    expect(report.safeHistory).toBe("not_verified");
    expect(report.scope).toContain("unlisted enabled module entries are not ruled out");
    expect(report.settlement?.independence).toBe("not_verified");
    expect(report.settlement).toMatchObject({
      totalAllocatedWei: "400",
      totalPaidWei: "100",
      reservedWei: "300",
    });
  });

  test("identifies unguarded owner custody without a proposed lock", async () => {
    const f = fixture();
    f.expected.lock = null;
    f.state.guard = zeroAddress;
    const report = await verifyCustody(f.client, f.expected);
    expect(report.custody).toBe("owner_controlled");
    expect(report.safe.threshold).toBe("2");
    expect(report.settlement).toBeNull();
    expect(report.holderOnly).toBe(false);
  });

  test("does not mistake a different guard or fallback for the approved lock", async () => {
    for (const field of ["guard", "fallback"] as const) {
      const f = fixture();
      f.state[field] = addr(900);
      const report = await verifyCustody(f.client, f.expected);
      expect(report.custody).toBe("not_verified");
      expect(report.checks.find((check) => check.name === `safe.${field}`)?.matches).toBe(false);
    }
  });

  test("reads every module page and rejects a hidden spending module", async () => {
    const f = fixture();
    f.state.modules.push(...Array.from({ length: 50 }, (_, i) => addr(100 + i)));
    const report = await verifyCustody(f.client, f.expected);
    expect(f.modulePages()).toBe(2);
    expect(report.safe.modules).toHaveLength(51);
    expect(report.custody).toBe("not_verified");
  });

  test("refuses malformed module pagination and storage", async () => {
    for (const field of ["badModuleCursor", "badStorage"] as const) {
      const f = fixture();
      f.state[field] = true;
      await expect(verifyCustody(f.client, f.expected)).rejects.toThrow();
    }
  });

  test("rejects missing or unexpected runtime even when getters look correct", async () => {
    for (const runtime of ["0x", "0x60016000f3"] as const) {
      const f = fixture();
      f.state.code.set(f.expected.lock!.guard.address, runtime);
      const report = await verifyCustody(f.client, f.expected);
      expect(report.custody).toBe("not_verified");
      expect(report.checks.find((check) => check.name === "guard.runtime")?.matches).toBe(false);
    }
  });

  test("rejects counterfeit custody contracts even when the manifest endorses their code", async () => {
    for (const name of ["safe", "safe.singleton", "splitter", "guard", "forwarder", "vault"] as const) {
      const f = fixture();
      const contract =
        name === "safe"
          ? f.expected.safe
          : name === "safe.singleton"
            ? f.expected.safe.singleton
            : name === "splitter"
              ? f.expected.splitter
              : f.expected.lock![name];
      contract.codeHash = CODE_HASH;
      f.state.code.set(contract.address, CODE);
      const report = await verifyCustody(f.client, f.expected);
      expect(report.custody).toBe("not_verified");
      expect(report.allocation).toBe("not_verified");
      expect(report.checks.find((check) => check.name === `${name}.runtime`)?.matches).toBe(true);
      expect(report.checks.find((check) => check.name === `${name}.release`)?.matches).toBe(false);
    }
  });

  test("does not identify a counterfeit unguarded Safe as owner-controlled", async () => {
    const f = fixture();
    f.expected.lock = null;
    f.state.guard = zeroAddress;
    f.expected.safe.codeHash = CODE_HASH;
    f.state.code.set(f.expected.safe.address, CODE);
    expect((await verifyCustody(f.client, f.expected)).custody).toBe("not_verified");
  });

  test("pins the vault's initial settlement week in its runtime and getter", async () => {
    const f = fixture();
    f.state.firstWeek += 604_800n;
    let report = await verifyCustody(f.client, f.expected);
    expect(report.checks.find((check) => check.name === "vault.firstWeek")?.matches).toBe(false);
    expect(report.custody).toBe("not_verified");
    f.expected.lock!.vault.firstWeek = String(f.state.firstWeek);
    report = await verifyCustody(f.client, f.expected);
    expect(report.checks.find((check) => check.name === "vault.firstWeek")?.matches).toBe(true);
    expect(report.checks.find((check) => check.name === "vault.release")?.matches).toBe(false);
    expect(report.custody).toBe("not_verified");
  });

  test("fails closed on incorrect destination, verifier, accounting or fee routing", async () => {
    for (const field of ["forwardVault", "verifier", "recipient"] as const) {
      const f = fixture();
      f.state[field] = addr(900);
      expect((await verifyCustody(f.client, f.expected)).custody).toBe("not_verified");
    }
    const f = fixture();
    f.state.reserved = 200n;
    expect((await verifyCustody(f.client, f.expected)).custody).toBe("not_verified");
  });

  test("refuses another network or a reorg during verification", async () => {
    const f = fixture();
    f.state.chainId = 1;
    await expect(verifyCustody(f.client, f.expected)).rejects.toThrow("chain");
    f.state.chainId = f.expected.chainId;
    f.state.reorg = true;
    await expect(verifyCustody(f.client, f.expected)).rejects.toThrow("block changed");
  });

  test("rejects malformed or incomplete manifests instead of filling defaults", () => {
    const expected = manifest();
    expect(custodyManifest.safeParse({ ...expected, lock: undefined }).success).toBe(false);
    expect(custodyManifest.safeParse({ ...expected, holderOnly: true }).success).toBe(false);
    expect(custodyManifest.safeParse({ ...expected, chainId: 1.5 }).success).toBe(false);
    expect(
      custodyManifest.safeParse({ ...expected, safe: { ...expected.safe, codeHash: keccak256("0x") } })
        .success,
    ).toBe(false);
    expect(
      custodyManifest.safeParse({ ...expected, safe: { ...expected.safe, address: zeroAddress } }).success,
    ).toBe(false);
    for (const value of [undefined, "0", "1", "Monday", "000345600", String(2n ** 64n)]) {
      expect(
        custodyManifest.safeParse({
          ...expected,
          lock: { ...expected.lock, vault: { ...expected.lock!.vault, firstWeek: value } },
        }).success,
      ).toBe(false);
    }
  });

  test("requires the known quorum implementation, threshold, policy and validator set", async () => {
    for (const change of ["threshold", "validators", "policy", "code", "owner"] as const) {
      const f = fixture();
      const verifier = f.expected.lock!.vault.verifier;
      if (change === "threshold") f.state.quorumThreshold = 1n;
      if (change === "validators") f.state.validators[2] = addr(900);
      if (change === "policy") f.state.verifierPolicy = pad("0x99", { size: 32 });
      if (change === "owner") f.state.owners[0] = verifier.validators[0].address;
      if (change === "code") {
        verifier.codeHash = CODE_HASH;
        f.state.verifierCodeHash = CODE_HASH;
        f.state.code.set(verifier.address, CODE);
      }
      const report = await verifyCustody(f.client, f.expected);
      expect(report.custody).toBe("not_verified");
      expect(report.allocation).toBe("not_verified");
      expect(report.holderOnly).toBe(false);
    }
  });

  test("requires explicit quorum trust metadata and sorted distinct validators", () => {
    const expected = manifest();
    const verifier = expected.lock!.vault.verifier;
    expect(
      custodyManifest.safeParse({
        ...expected,
        lock: {
          ...expected.lock,
          vault: {
            ...expected.lock!.vault,
            verifier: { address: verifier.address, codeHash: verifier.codeHash },
          },
        },
      }).success,
    ).toBe(false);
    verifier.validators.reverse();
    expect(custodyManifest.safeParse(expected).success).toBe(false);
    verifier.validators.reverse();
    verifier.validators[1] = verifier.validators[0];
    expect(custodyManifest.safeParse(expected).success).toBe(false);
  });
});
