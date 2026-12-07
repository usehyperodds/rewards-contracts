import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import rewards from "../artifacts/rewards.json";
import deployed from "../deployments/mainnet-uma-2026-12-06.json";
import published from "../deployments/robinhood-current.json";
import {
  CUSTODY_ABI,
  type CustodyManifest,
  type CustodyReport,
  custodyManifest,
  custodyRuntimes,
  quorumRuntime,
  verifyCustody,
} from "../tools/custody";
import { CustodyConfigError } from "../tools/custody-release";
import { BASE_CUSTODY_LAG, createCustodyStatus, recentCustodyClient } from "../tools/custody-status";
import { UMA_CUSTODY_SERVICES, type UmaVerifier, umaCustodyRuntimes } from "../tools/custody-uma";
import safeRelease from "./fixtures/safe-1.4.1.json";

const addr = (n: number) => pad(toHex(n), { size: 20 });
const CODE = "0x60006000f3";
const CODE_HASH = keccak256(CODE);
const BLOCK = 123n;
const BLOCK_HASH = pad("0x1234", { size: 32 });
const SENTINEL = addr(1);
const GUARD_SLOT = keccak256(toHex("guard_manager.guard.address"));
const FALLBACK_SLOT = keccak256(toHex("fallback_manager.handler.address"));

function manifest() {
  const expected = {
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
  } satisfies CustodyManifest;
  const runtime = custodyRuntimes(expected);
  expected.splitter.codeHash = keccak256(runtime.splitter);
  expected.lock!.guard.codeHash = keccak256(runtime.guard!);
  expected.lock!.forwarder.codeHash = keccak256(runtime.forwarder!);
  expected.lock!.vault.codeHash = keccak256(runtime.vault!);
  return expected as Omit<typeof expected, "lock"> & { lock: typeof expected.lock | null };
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
    expect(report.settlement).toMatchObject({ model: "validator_quorum", independence: "not_verified" });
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
    await expect(verifyCustody(f.client, f.expected)).rejects.toBeInstanceOf(CustodyConfigError);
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

describe("public custody status cache", () => {
  test("coalesces reads, expires results and drops stale success on failure", async () => {
    const f = fixture();
    const report = await verifyCustody(f.client, f.expected);
    let now = 1_800_000_000_000;
    let calls = 0;
    let fail = false;
    const status = createCustodyStatus(
      async () => {
        calls++;
        if (fail) throw new Error("RPC with a credential must not reach public output.");
        return report;
      },
      () => now,
    );
    const [first, other] = await Promise.all([status(), status()]);
    expect(first).toBe(other);
    expect(first.ok).toBe(true);
    expect(calls).toBe(1);
    now += 29_000;
    expect(await status()).toBe(first);
    now += 1_000;
    fail = true;
    const unavailable = await status();
    expect(unavailable.ok).toBe(false);
    expect(unavailable.report).toBeNull();
    expect(JSON.stringify(unavailable)).not.toContain("credential");
    expect(calls).toBe(2);
    now += 4_999;
    expect(await status()).toBe(unavailable);
    now += 1;
    fail = false;
    expect((await status()).ok).toBe(true);
    expect(calls).toBe(3);
  });

  test("does not report an old or implausibly future block as fresh", async () => {
    const f = fixture();
    const report = await verifyCustody(f.client, f.expected);
    for (const now of [1_800_000_121_000, 1_799_999_969_000]) {
      const status = createCustodyStatus(
        async () => report,
        () => now,
      );
      expect(await status()).toMatchObject({ ok: false, report: null, reason: "stale_block" });
    }
  });
});

function headFixture() {
  const state = { latest: 1000n as bigint | null, unavailable: false, hash: pad("0x01", { size: 32 }) };
  const calls: { method: string; params: readonly unknown[] }[] = [];
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method, params }) {
          const args = (params ?? []) as readonly unknown[];
          calls.push({ method, params: args });
          if (method === "eth_getBlockByNumber") {
            if (state.unavailable && args[0] !== "latest") throw new Error("unsupported block number");
            return {
              number: args[0] === "latest" ? (state.latest === null ? null : toHex(state.latest)) : args[0],
              hash: state.hash,
              timestamp: toHex(1_800_000_000),
              gasLimit: "0x0",
              gasUsed: "0x0",
              difficulty: "0x0",
              size: "0x0",
              transactions: [],
            };
          }
          if (method === "eth_getCode") {
            if (args[1] !== toHex(744n)) throw new Error("unsupported block number");
            return "0x6000";
          }
          throw new Error("Unexpected RPC method.");
        },
      },
      { retryCount: 0 },
    ),
  });
  return { client, calls, state };
}

describe("recent custody RPC checkpoint", () => {
  test("reads state behind the advertised head and forwards canonical hash rechecks", async () => {
    const f = headFixture();
    const client = await recentCustodyClient(f.client);
    const block = await client.getBlock({ blockTag: "latest" });
    expect(block.number).toBe(744n);
    expect(await client.getCode({ address: addr(1), blockNumber: block.number! })).toBe("0x6000");
    f.state.latest = 1100n;
    expect((await client.getBlock({ blockTag: "latest" })).number).toBe(744n);
    f.state.hash = pad("0x02", { size: 32 });
    expect((await client.getBlock({ blockNumber: block.number! })).hash).not.toBe(block.hash);
    expect(f.calls.filter((call) => call.params[0] === "latest")).toHaveLength(1);
  });

  test("does not fall back to the unreadable head when the recent checkpoint fails", async () => {
    const f = headFixture();
    const client = await recentCustodyClient(f.client);
    f.state.unavailable = true;
    await expect(client.getBlock({ blockTag: "latest" })).rejects.toThrow("unsupported block number");
    expect(f.calls.at(-1)?.params[0]).toBe(toHex(744n));
  });

  test("Base checkpoints sit a few blocks behind the head", async () => {
    const f = headFixture();
    const client = await recentCustodyClient(f.client, BASE_CUSTODY_LAG);
    expect((await client.getBlock({ blockTag: "latest" })).number).toBe(1000n - BASE_CUSTODY_LAG);
  });

  test("refuses an unmined head and never requests a negative height", async () => {
    const f = headFixture();
    f.state.latest = null;
    await expect(recentCustodyClient(f.client)).rejects.toThrow("unmined block");
    f.state.latest = 12n;
    const client = await recentCustodyClient(f.client);
    expect((await client.getBlock({ blockTag: "latest" })).number).toBe(12n);
  });

  test("keeps the 120 second age limit for the recent checkpoint", async () => {
    const f = headFixture();
    const client = await recentCustodyClient(f.client);
    const block = await client.getBlock({ blockTag: "latest" });
    const status = createCustodyStatus(
      async () => ({ block: { timestamp: String(block.timestamp) } }) as CustodyReport,
      () => 1_800_000_121_000,
    );
    expect(await status()).toMatchObject({ ok: false, reason: "stale_block", report: null });
  });
});

function umaFixture() {
  const original = fixture();
  const expected: CustodyManifest = structuredClone(original.expected);
  const services = UMA_CUSTODY_SERVICES;
  const verifier: UmaVerifier = {
    model: "uma_ccip",
    address: expected.lock!.vault.verifier.address,
    codeHash: CODE_HASH,
    router: { address: services.destinationRouter, codeHash: CODE_HASH },
    source: {
      chainId: 8453,
      selector: services.baseSelector,
      inputLog: { address: addr(40), codeHash: CODE_HASH, publisher: addr(41) },
      relay: {
        address: addr(42),
        codeHash: CODE_HASH,
        oracle: { address: services.oracle, codeHash: CODE_HASH },
        currency: { address: services.currency, codeHash: CODE_HASH },
        router: { address: services.baseRouter, codeHash: CODE_HASH },
        destinationSelector: services.destinationSelector,
        rulesHash: pad("0x06", { size: 32 }),
        rulesUri: "https://example.test/uma-rules.txt",
        liveness: "172800",
        minimumBondWei: "110000000000000000",
        gasLimit: 200000,
      },
    },
  };
  expected.lock!.vault.verifier = verifier;
  const state = {
    chainId: 8453,
    timestamp: 1_800_000_000,
    reorg: false,
    outage: false,
    overrides: new Map<string, unknown>(),
    code: new Map<Address, Hex>(),
  };
  const reads: { chain: string; method: string; block: unknown }[] = [];
  const refresh = () => {
    const sourceRuntime = umaCustodyRuntimes(verifier, expected.lock!.vault, expected.chainId);
    verifier.codeHash = keccak256(sourceRuntime.verifier);
    verifier.source.relay.codeHash = keccak256(sourceRuntime.relay);
    verifier.source.inputLog.codeHash = keccak256(sourceRuntime.inputLog);
    const runtime = custodyRuntimes(expected);
    expected.lock!.vault.codeHash = keccak256(runtime.vault!);
    original.state.verifierCodeHash = verifier.codeHash;
    original.state.code.set(verifier.address, sourceRuntime.verifier);
    original.state.code.set(expected.lock!.vault.address, runtime.vault!);
    original.state.code.set(verifier.router.address, CODE);
    state.code.set(verifier.source.relay.address, sourceRuntime.relay);
    state.code.set(verifier.source.inputLog.address, sourceRuntime.inputLog);
    for (const service of [
      verifier.source.relay.oracle,
      verifier.source.relay.currency,
      verifier.source.relay.router,
    ])
      state.code.set(service.address, CODE);
  };
  refresh();
  const values = () => {
    const source = verifier.source;
    const relay = source.relay;
    const vault = expected.lock!.vault;
    return {
      verifier: {
        router: verifier.router.address,
        sourceSelector: BigInt(source.selector),
        sourceRelay: relay.address,
        destinationChainId: BigInt(expected.chainId),
        vault: vault.address,
        policyHash: vault.policyHash,
      },
      inputLog: {
        publisher: source.inputLog.publisher,
        policyHash: vault.policyHash,
        firstWeek: BigInt(vault.firstWeek),
        chainId: BigInt(source.chainId),
      },
      relay: {
        oracle: relay.oracle.address,
        currency: relay.currency.address,
        inputLog: source.inputLog.address,
        router: relay.router.address,
        sourceChainId: BigInt(source.chainId),
        destinationSelector: BigInt(relay.destinationSelector),
        destinationChainId: BigInt(expected.chainId),
        destinationVerifier: verifier.address,
        vault: vault.address,
        policyHash: vault.policyHash,
        rulesHash: relay.rulesHash,
        rulesUri: relay.rulesUri,
        liveness: BigInt(relay.liveness),
        minimumBond: BigInt(relay.minimumBondWei),
        gasLimit: relay.gasLimit,
        IDENTIFIER: pad(toHex("ASSERT_TRUTH2"), { size: 32, dir: "right" }),
      },
    };
  };
  const response = (kind: "verifier" | "inputLog" | "relay", data: Hex) => {
    const abi = (
      kind === "verifier"
        ? rewards.contracts.CcipRewardVerifier.abi
        : kind === "inputLog"
          ? rewards.contracts.RewardInputLog.abi
          : rewards.contracts.OptimisticRewardRelay.abi
    ) as Abi;
    const { functionName } = decodeFunctionData({ abi, data });
    const fields = values()[kind] as Record<string, unknown>;
    const result = state.overrides.get(`${kind}.${functionName}`) ?? fields[functionName];
    if (result === undefined) throw new Error("Unexpected UMA getter.");
    return encodeFunctionResult({ abi, functionName, result });
  };
  const destination = createPublicClient({
    transport: custom(
      {
        async request({ method, params }) {
          if (method === "eth_call") {
            const args = params as unknown as [{ to: Address; data: Hex }, unknown];
            if (args[0].to.toLowerCase() === verifier.address) {
              reads.push({ chain: "destination", method, block: args[1] });
              return response("verifier", args[0].data);
            }
          }
          return original.client.request({ method, params } as Parameters<typeof original.client.request>[0]);
        },
      },
      { retryCount: 0 },
    ),
  });
  const base = createPublicClient({
    transport: custom(
      {
        async request({ method, params }) {
          if (state.outage) throw new Error("SECRET_RPC_CREDENTIAL");
          const args = (params ?? []) as unknown[];
          if (method === "eth_chainId") return toHex(state.chainId);
          if (method === "eth_getBlockByNumber")
            return {
              number: toHex(456),
              hash:
                state.reorg && args[0] !== "latest"
                  ? pad("0x9999", { size: 32 })
                  : pad("0x456", { size: 32 }),
              timestamp: toHex(state.timestamp),
              gasLimit: "0x0",
              gasUsed: "0x0",
              difficulty: "0x0",
              size: "0x0",
              transactions: [],
            };
          reads.push({ chain: "source", method, block: args[1] });
          if (method === "eth_getCode")
            return state.code.get(String(args[0]).toLowerCase() as Address) ?? "0x";
          if (method !== "eth_call") throw new Error("Unexpected Base RPC method.");
          const call = args[0] as { to: Address; data: Hex };
          return response(
            call.to.toLowerCase() === verifier.source.inputLog.address ? "inputLog" : "relay",
            call.data,
          );
        },
      },
      { retryCount: 0 },
    ),
  });
  return {
    expected,
    verifier,
    state,
    reads,
    refresh,
    base,
    destination,
    destinationState: original.state,
    destinationReads: original.reads,
  };
}

describe("UMA and CCIP custody verification", () => {
  test("the published expected lock matches all deployed contracts and compiled runtimes", () => {
    const manifest = custodyManifest.parse(published);
    const lock = manifest.lock!;
    const verifier = lock.vault.verifier;
    if (verifier.model !== "uma_ccip") throw new Error("Expected the deployed UMA verifier.");
    const runtime = custodyRuntimes(manifest);
    const source = umaCustodyRuntimes(verifier, lock.vault, manifest.chainId);
    const pins = [
      ["robinhood.guard", lock.guard, runtime.guard!],
      ["robinhood.forwarder", lock.forwarder, runtime.forwarder!],
      ["robinhood.vault", lock.vault, runtime.vault!],
      ["robinhood.verifier", verifier, runtime.verifier!],
      ["base.inputLog", verifier.source.inputLog, source.inputLog],
      ["base.relay", verifier.source.relay, source.relay],
    ] as const;
    for (const [id, pin, code] of pins) {
      const contract = deployed.chains.flatMap((chain) => chain.contracts).find((item) => item.id === id)!;
      expect(contract.address.toLowerCase()).toBe(pin.address);
      expect(contract.runtimeCodeHash).toBe(pin.codeHash);
      expect(pin.codeHash).toBe(keccak256(code));
    }
    expect(deployed.policyHash).toBe(lock.vault.policyHash);
    expect(lock.vault.firstWeek).toBe(deployed.firstWeekUnixSeconds);
    expect(deployed.publisher).toBe(verifier.source.inputLog.publisher);
    expect(deployed.rules.sha256).toBe(verifier.source.relay.rulesHash);
    expect(verifier.source.relay.rulesUri).toBe(deployed.rules.uri);
  });

  test("an expected lock stays owner-controlled until live settings match, then refreshes without endorsing source data", async () => {
    const f = umaFixture();
    f.destinationState.guard = zeroAddress;
    f.destinationState.fallback = addr(900);
    f.destinationState.modules = [addr(901)];
    let now = 1_800_000_000_000;
    const status = createCustodyStatus(
      () => verifyCustody(f.destination, f.expected, f.base),
      () => now,
    );
    expect(await status()).toMatchObject({
      ok: true,
      report: { custody: "owner_controlled", allocation: "not_verified", holderOnly: false },
    });
    f.destinationState.guard = f.expected.lock!.guard.address;
    f.destinationState.fallback = zeroAddress;
    f.destinationState.modules = [f.expected.lock!.forwarder.address];
    now += 30_000;
    expect(await status()).toMatchObject({
      ok: true,
      report: {
        custody: "matches_manifest",
        allocation: "uma_ccip",
        holderOnly: false,
        safeHistory: "not_verified",
        settlement: {
          sourceAuthenticity: "not_verified",
          challengeCoverage: "not_verified",
          providerConfiguration: "trusted",
        },
      },
    });
  });

  test("checks both known releases and every immutable link at independently pinned blocks", async () => {
    const f = umaFixture();
    const report = await verifyCustody(f.destination, f.expected, f.base);
    expect(report.custody).toBe("matches_manifest");
    expect(report.allocation).toBe("uma_ccip");
    expect(report.holderOnly).toBe(false);
    expect(report.settlement).toMatchObject({
      model: "uma_ccip",
      challengeCoverage: "not_verified",
      sourceAuthenticity: "not_verified",
      providerConfiguration: "trusted",
      source: {
        chainId: 8453,
        block: { number: "456" },
        publisher: f.verifier.source.inputLog.publisher,
        liveness: "172800",
      },
    });
    expect(f.reads.filter((r) => r.chain === "source").every((r) => r.block === toHex(456))).toBe(true);
    expect(f.reads.filter((r) => r.chain === "destination").every((r) => r.block === toHex(BLOCK))).toBe(
      true,
    );
    expect(f.destinationReads.every((r) => r.block === toHex(BLOCK))).toBe(true);
    expect(report.scope).toContain("honest challengers");
  });

  test("rejects broken cross-chain, policy, publisher and challenge configuration getters", async () => {
    const mismatches: [string, unknown][] = [
      ["verifier.router", addr(900)],
      ["verifier.sourceRelay", addr(900)],
      ["verifier.sourceSelector", 1n],
      ["verifier.destinationChainId", 1n],
      ["verifier.policyHash", pad("0x99", { size: 32 })],
      ["verifier.vault", addr(900)],
      ["relay.inputLog", addr(900)],
      ["relay.destinationVerifier", addr(900)],
      ["relay.destinationChainId", 1n],
      ["relay.sourceChainId", 1n],
      ["relay.destinationSelector", 1n],
      ["relay.vault", addr(900)],
      ["relay.policyHash", pad("0x99", { size: 32 })],
      ["relay.rulesHash", pad("0x99", { size: 32 })],
      ["relay.rulesUri", "https://example.test/wrong-rules"],
      ["relay.liveness", 86400n],
      ["relay.minimumBond", 1n],
      ["relay.gasLimit", 1],
      ["relay.IDENTIFIER", pad(toHex("ASSERT_TRUTH"), { size: 32, dir: "right" })],
      ["inputLog.publisher", addr(900)],
      ["inputLog.chainId", 1n],
      ["inputLog.firstWeek", 1n],
      ["inputLog.policyHash", pad("0x99", { size: 32 })],
    ];
    for (const [name, value] of mismatches) {
      const f = umaFixture();
      f.state.overrides.set(name, value);
      const report = await verifyCustody(f.destination, f.expected, f.base);
      expect(report.custody).toBe("not_verified");
      expect(report.allocation).toBe("not_verified");
      expect(report.holderOnly).toBe(false);
    }
  });

  test("a manifest cannot endorse counterfeit verifier, relay or log code", async () => {
    for (const name of ["verifier", "relay", "inputLog"] as const) {
      const f = umaFixture();
      const contract = name === "verifier" ? f.verifier : f.verifier.source[name];
      contract.codeHash = CODE_HASH;
      if (name === "verifier") f.destinationState.code.set(contract.address, CODE);
      else f.state.code.set(contract.address, CODE);
      const report = await verifyCustody(f.destination, f.expected, f.base);
      expect(
        report.checks.find(
          (c) => c.name === (name === "verifier" ? "verifier.release" : `source.${name}.release`),
        )?.matches,
      ).toBe(false);
      expect(report.allocation).toBe("not_verified");
    }
  });

  test("pins provider service code and known addresses even when custom relay code matches its manifest", async () => {
    for (const name of ["oracle", "currency", "router"] as const) {
      const f = umaFixture();
      f.verifier.source.relay[name].address = addr(900);
      f.refresh();
      const report = await verifyCustody(f.destination, f.expected, f.base);
      expect(report.checks.find((c) => c.name === "source.relay.release")?.matches).toBe(true);
      expect(report.checks.find((c) => c.name === `source.relay.${name}.service`)?.matches).toBe(false);
      expect(report.allocation).toBe("not_verified");
    }
    const f = umaFixture();
    f.state.code.set(f.verifier.source.relay.oracle.address, "0x");
    expect((await verifyCustody(f.destination, f.expected, f.base)).custody).toBe("not_verified");
  });

  test("rejects an unapproved challenge duration and every missing source configuration", async () => {
    const f = umaFixture();
    f.verifier.source.relay.liveness = "86400";
    f.refresh();
    expect((await verifyCustody(f.destination, f.expected, f.base)).allocation).toBe("not_verified");
    const copy = structuredClone(f.expected);
    delete (copy.lock!.vault.verifier as unknown as Record<string, unknown>).source;
    expect(custodyManifest.safeParse(copy).success).toBe(false);
    f.verifier.source.relay.rulesUri = "https://user:password@example.test/rules";
    expect(custodyManifest.safeParse(f.expected).success).toBe(false);
  });

  test("requires an explicit Base client and refuses either chain reorg or wrong source chain", async () => {
    let f = umaFixture();
    await expect(verifyCustody(f.destination, f.expected)).rejects.toThrow("explicit Base");
    await expect(verifyCustody(f.destination, f.expected)).rejects.toBeInstanceOf(CustodyConfigError);
    f = umaFixture();
    f.state.chainId = 1;
    await expect(verifyCustody(f.destination, f.expected, f.base)).rejects.toThrow("Base RPC chain");
    await expect(verifyCustody(f.destination, f.expected, f.base)).rejects.toBeInstanceOf(CustodyConfigError);
    f = umaFixture();
    f.state.reorg = true;
    await expect(verifyCustody(f.destination, f.expected, f.base)).rejects.toThrow(
      "Base verification block changed",
    );
    await expect(verifyCustody(f.destination, f.expected, f.base)).rejects.not.toBeInstanceOf(
      CustodyConfigError,
    );
    f = umaFixture();
    f.destinationState.reorg = true;
    await expect(verifyCustody(f.destination, f.expected, f.base)).rejects.toThrow(
      "Verification block changed",
    );
  });

  test("public status refuses an old Base checkpoint even with a fresh Robinhood checkpoint", async () => {
    const f = umaFixture();
    f.state.timestamp -= 121;
    const report = await verifyCustody(f.destination, f.expected, f.base);
    const status = createCustodyStatus(
      async () => report,
      () => 1_800_000_000_000,
    );
    expect(await status()).toMatchObject({ ok: false, reason: "stale_block", report: null });
  });

  test("a Base outage cannot reuse successful custody status or expose RPC secrets", async () => {
    const f = umaFixture();
    let now = 1_800_000_000_000;
    const status = createCustodyStatus(
      () => verifyCustody(f.destination, f.expected, f.base),
      () => now,
    );
    expect((await status()).ok).toBe(true);
    now += 30_000;
    f.state.outage = true;
    const failed = await status();
    expect(failed.ok).toBe(false);
    expect(failed.report).toBeNull();
    expect(JSON.stringify(failed)).not.toContain("SECRET");
  });
});

describe("custody CLI", () => {
  const script = join(import.meta.dir, "../scripts/custody.ts");
  const secret = "SECRET_RPC_CREDENTIAL";

  async function cli(f: ReturnType<typeof umaFixture>, extra: (rpc: string, base: string) => string[]) {
    const directory = await mkdtemp(join(tmpdir(), "custody-cli-"));
    const calls: { chain: "base" | "rh"; method: string; params: unknown[] }[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const chain = new URL(request.url).pathname.startsWith("/base") ? "base" : "rh";
        const client = chain === "base" ? f.base : f.destination;
        const answer = async (call: { id: number; method: string; params?: unknown[] }) => {
          calls.push({ chain, method: call.method, params: call.params ?? [] });
          try {
            const result = await client.request({ method: call.method, params: call.params } as Parameters<
              typeof client.request
            >[0]);
            return { jsonrpc: "2.0", id: call.id, result };
          } catch (error) {
            return {
              jsonrpc: "2.0",
              id: call.id,
              error: { code: -32000, message: (error as Error).message },
            };
          }
        };
        const body = await request.json();
        return Response.json(Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body));
      },
    });
    try {
      const manifestPath = join(directory, "manifest.json");
      await writeFile(manifestPath, JSON.stringify(f.expected));
      const args = extra(
        `http://127.0.0.1:${server.port}/rh/${secret}`,
        `http://127.0.0.1:${server.port}/base/${secret}`,
      );
      const child = Bun.spawn([process.execPath, script, "--manifest", manifestPath, ...args], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code, stdout, stderr, calls };
    } finally {
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  }

  const both = (rpc: string, base: string) => ["--rpc", rpc, "--base-rpc", base];

  test("exits 0 on a match and 1 with the report on stdout while custody is owner-controlled", async () => {
    const f = umaFixture();
    const matched = await cli(f, both);
    expect(matched.code).toBe(0);
    expect(JSON.parse(matched.stdout).custody).toBe("matches_manifest");
    // The fixture's Base head is 456; reading it directly is what failed on load-balanced RPCs.
    expect(
      matched.calls.some(
        (call) =>
          call.chain === "base" &&
          call.method === "eth_getBlockByNumber" &&
          call.params[0] === toHex(456n - BASE_CUSTODY_LAG),
      ),
    ).toBe(true);
    f.destinationState.guard = zeroAddress;
    f.destinationState.fallback = addr(900);
    f.destinationState.modules = [addr(901)];
    const owned = await cli(f, both);
    expect(owned.code).toBe(1);
    expect(JSON.parse(owned.stdout).custody).toBe("owner_controlled");
    expect(owned.stderr).toBe("");
  }, 30_000);

  test("exits 2 with the full reason for a missing Base RPC or a wrong chain", async () => {
    const f = umaFixture();
    const missing = await cli(f, (rpc) => ["--rpc", rpc]);
    expect(missing.code).toBe(2);
    expect(missing.stdout).toBe("");
    expect(JSON.parse(missing.stderr).error).toContain("--base-rpc is required");
    f.state.chainId = 1;
    const wrong = await cli(f, both);
    expect(wrong.code).toBe(2);
    expect(JSON.parse(wrong.stderr).error).toBe(
      "Base RPC chain 1 does not match the manifest's source chain 8453.",
    );
    expect(wrong.stderr).not.toContain(secret);
  }, 30_000);

  test("exits 3 on an RPC failure without printing the RPC URL or provider text", async () => {
    const f = umaFixture();
    f.state.outage = true;
    const failed = await cli(f, both);
    expect(failed.code).toBe(3);
    expect(failed.stdout).toBe("");
    expect(failed.stderr).not.toContain(secret);
    expect(failed.stderr).not.toContain("127.0.0.1");
    expect(JSON.parse(failed.stderr).error).toContain("an RPC read failed");
  }, 30_000);

  test("never echoes a bare argument, which may be a keyed URL", async () => {
    const f = umaFixture();
    const bare = await cli(f, (rpc) => [rpc]);
    expect(bare.code).toBe(2);
    expect(bare.stderr).not.toContain(secret);
  }, 30_000);
});
