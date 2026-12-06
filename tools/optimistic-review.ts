import { createHash } from "node:crypto";
import {
  type Abi,
  type Address,
  encodeAbiParameters,
  type Hex,
  type PublicClient,
  pad,
  parseAbiItem,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { z } from "zod";
import rewards from "../artifacts/rewards.json";
import { InputEvidenceError, inputEvidenceSchema, verifyInputEvidenceRpc } from "./input-evidence";
import { canonicalSettlementJson, recomputeSettlement, settlementBundleSchema } from "./settlement";

export const MAX_ASSERTION_ARCHIVE_BYTES = 64 * 1024 * 1024;
export const assertionArchiveSchema = z.strictObject({
  version: z.literal(1),
  bundle: settlementBundleSchema,
  inputs: inputEvidenceSchema,
});

const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform((value) => value.toLowerCase() as Address);
const nonzeroAddress = address.refine((value) => value !== zeroAddress);
const hash = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .transform((value) => value.toLowerCase() as Hex);
const nonzeroHash = hash.refine((value) => value !== zeroHash);
const uint = z
  .bigint()
  .min(0n)
  .max(2n ** 256n - 1n);
export const optimisticRelayConfigSchema = z.strictObject({
  oracle: nonzeroAddress,
  currency: nonzeroAddress,
  inputLog: nonzeroAddress,
  router: nonzeroAddress,
  sourceChainId: uint,
  destinationSelector: uint,
  destinationChainId: uint,
  destinationVerifier: nonzeroAddress,
  vault: nonzeroAddress,
  policyHash: nonzeroHash,
  rulesHash: nonzeroHash,
  rulesUri: z.string().min(1).max(512),
  liveness: uint,
  minimumBond: uint,
  gasLimit: z.number().int().positive(),
});
export type OptimisticRelayConfig = z.infer<typeof optimisticRelayConfigSchema>;

const relayArtifact = rewards.contracts.OptimisticRewardRelay;
export const RELAY_ABI = relayArtifact.abi as Abi;
export const PROPOSED = parseAbiItem(
  "event Proposed(bytes32 indexed assertionId, bytes32 indexed statement, address indexed asserter, uint256 bond, bytes32 evidenceHash, string evidenceUri)",
);
const ASSERTION_MADE = parseAbiItem(
  "event AssertionMade(bytes32 indexed assertionId, bytes32 domainId, bytes claim, address indexed asserter, address callbackRecipient, address escalationManager, address caller, uint64 expirationTime, address currency, uint256 bond, bytes32 indexed identifier)",
);
export const ORACLE_ABI = [
  {
    type: "function",
    name: "getAssertion",
    stateMutability: "view",
    inputs: [{ name: "assertionId", type: "bytes32" }],
    outputs: [
      {
        name: "assertion",
        type: "tuple",
        components: [
          {
            name: "escalationManagerSettings",
            type: "tuple",
            components: [
              { name: "arbitrateViaEscalationManager", type: "bool" },
              { name: "discardOracle", type: "bool" },
              { name: "validateDisputers", type: "bool" },
              { name: "assertingCaller", type: "address" },
              { name: "escalationManager", type: "address" },
            ],
          },
          { name: "asserter", type: "address" },
          { name: "assertionTime", type: "uint64" },
          { name: "settled", type: "bool" },
          { name: "currency", type: "address" },
          { name: "expirationTime", type: "uint64" },
          { name: "settlementResolution", type: "bool" },
          { name: "domainId", type: "bytes32" },
          { name: "identifier", type: "bytes32" },
          { name: "bond", type: "uint256" },
          { name: "callbackRecipient", type: "address" },
          { name: "disputer", type: "address" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "getMinimumBond",
    stateMutability: "view",
    inputs: [{ name: "currency", type: "address" }],
    outputs: [{ name: "bond", type: "uint256" }],
  },
] as const;

const REPORT_ABI = [
  { type: "uint256" },
  { type: "address" },
  { type: "bytes32" },
  { type: "uint64" },
  { type: "bytes32" },
  { type: "uint256" },
  { type: "bytes32" },
] as const;
const BASE_ORACLE = "0x2abf1bd76655de80edb3086114315eec75af500c";
const BASE_WETH = "0x4200000000000000000000000000000000000006";
const BASE_ROUTER = "0x881e3a65b4d4a04dd529061dd0071cf975f58bcd";
const IDENTIFIER = pad(toHex("ASSERT_TRUTH2"), { size: 32, dir: "right" });
const sha256 = (bytes: Uint8Array): Hex => `0x${createHash("sha256").update(bytes).digest("hex")}`;

class ReviewFailure extends Error {}
function requireReview(condition: boolean, message: string): asserts condition {
  if (!condition) throw new ReviewFailure(message);
}

export function optimisticRelayRuntime(config: OptimisticRelayConfig): Hex {
  const { rulesUri: _, ...immutables } = config;
  const layout = relayArtifact.immutables as Record<string, { start: number; length: number }[]>;
  requireReview(
    Object.keys(layout).sort().join() === Object.keys(immutables).sort().join(),
    "The relay release immutable layout differs.",
  );
  let runtime = relayArtifact.deployedBytecode;
  for (const [name, ranges] of Object.entries(layout)) {
    const value = immutables[name as keyof typeof immutables];
    const encoded = pad(typeof value === "string" ? value : toHex(value), { size: 32 }).slice(2);
    for (const range of ranges) {
      requireReview(range.length === 32, "The relay immutable width differs.");
      const offset = 2 + range.start * 2;
      runtime = `${runtime.slice(0, offset)}${encoded}${runtime.slice(offset + 64)}`;
    }
  }
  return runtime as Hex;
}

export function parseAssertionArchive(bytes: Uint8Array) {
  requireReview(
    bytes.byteLength > 0 && bytes.byteLength <= MAX_ASSERTION_ARCHIVE_BYTES,
    "The local archive must be nonempty and at most 64 MiB.",
  );
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ReviewFailure("The local archive is not valid UTF-8 JSON.");
  }
  return assertionArchiveSchema.parse(value);
}

export function verifyAssertionBundle(
  archive: z.infer<typeof assertionArchiveSchema>,
  config: Pick<OptimisticRelayConfig, "inputLog" | "destinationChainId" | "vault" | "rulesHash">,
  expectedPolicyHash: Hex,
) {
  const { bundle, inputs } = archive;
  requireReview(
    inputs.chainId === 8453 &&
      inputs.inputLog === config.inputLog &&
      inputs.policyHash === expectedPolicyHash &&
      bundle.policyHash === expectedPolicyHash &&
      inputs.week === bundle.week &&
      bundle.chainId === Number(config.destinationChainId) &&
      bundle.vault === config.vault &&
      inputs.card.rulesHash === config.rulesHash,
    "The archive has a different log, week, policy, rules or destination.",
  );
  requireReview(
    bundle.blocks.published === inputs.card.publishedBlock &&
      bundle.price.tokenEth === inputs.card.price.tokenEth &&
      bundle.price.ethUsd === inputs.card.price.ethUsd,
    "The calculation changes the committed publication block or prices.",
  );
  requireReview(
    canonicalSettlementJson(bundle.card.map((entry) => entry.outcome).sort((a, b) => a - b)) ===
      canonicalSettlementJson(inputs.card.markets.map((entry) => entry.outcome).sort((a, b) => a - b)),
    "The calculation omits or adds an initial card market.",
  );
  const latest = new Map<string, Map<number, { time: number; sequence: bigint; probabilityBps: number }>>();
  for (const record of inputs.records) {
    if (record.kind !== "forecast") continue;
    const holder = latest.get(record.message.holder) ?? new Map();
    for (const line of record.message.lines) {
      const previous = holder.get(line.outcome);
      const sequence = BigInt(record.sequence);
      if (
        !previous ||
        record.message.time > previous.time ||
        (record.message.time === previous.time && sequence > previous.sequence)
      ) {
        holder.set(line.outcome, {
          time: record.message.time,
          sequence,
          probabilityBps: line.probabilityBps,
        });
      }
    }
    latest.set(record.message.holder, holder);
  }
  requireReview(bundle.holders.length === latest.size, "The calculation omits or adds a forecast holder.");
  for (const holder of bundle.holders) {
    const lines = latest.get(holder.holder);
    requireReview(
      !!lines &&
        lines.size === holder.lines.length &&
        holder.lines.every((line) => lines.get(line.outcome)?.probabilityBps === line.probabilityBps),
      "The calculation differs from the latest signed forecasts and log sequence tie-breaks.",
    );
  }
  let review: ReturnType<typeof recomputeSettlement>;
  try {
    review = recomputeSettlement(bundle, expectedPolicyHash);
  } catch {
    throw new ReviewFailure("The supplied settlement arithmetic or policy is inconsistent.");
  }
  const proposal = review.proposal;
  const report = encodeAbiParameters(REPORT_ABI, [
    BigInt(proposal.chainId),
    proposal.vault,
    proposal.policyHash,
    BigInt(proposal.weekSeconds),
    proposal.root,
    BigInt(proposal.totalWei),
    proposal.inputsHash,
  ]);
  return { review, report };
}

const checkNames = [
  "archiveSchema",
  "chainSnapshot",
  "relayRuntime",
  "relayConfiguration",
  "proposalEvent",
  "archiveHash",
  "oracleAssertion",
  "oracleClaim",
  "settlement",
  "inputLog",
  "stableSnapshot",
] as const;
type CheckName = (typeof checkNames)[number];
type Check = { status: "not_checked" | "passed" | "failed" | "unavailable"; detail?: string };
export interface AssertionReview {
  version: 1;
  status: "review_required" | "checks_failed" | "unavailable";
  safeToApprove: false;
  sourceAuthenticity: "not_verified";
  rulesDocument: "not_verified";
  checks: Record<CheckName, Check>;
  relay: Address;
  assertionId: Hex;
  expectedPolicyHash: Hex;
  fromBlock: string;
  block?: { number: string; hash: Hex; timestamp: string };
  configuration?: Record<string, string | number>;
  evidence?: { uri: string; sha256: Hex; bytes: number };
  assertion?: {
    asserter: Address;
    bondWei: string;
    currentMinimumBondWei: string;
    assertedAt: string;
    expiresAt: string;
    disputedBy: Address | null;
    settled: boolean;
    resolution: boolean | null;
    relayFinalized: boolean;
    relayAccepted: boolean;
    challengeAtCheckedBlock: string;
  };
  settlement?: { root: Hex; totalWei: string; inputsHash: Hex; statement: Hex; week: string };
  inputLog?: Awaited<ReturnType<typeof verifyInputEvidenceRpc>>;
  sourceReferences?: z.infer<typeof settlementBundleSchema>["sources"];
  limitations: string[];
}

export async function reviewOptimisticAssertion(
  client: PublicClient,
  options: { relay: Address; assertionId: Hex; expectedPolicyHash: Hex; fromBlock: bigint },
  bytes: Uint8Array,
): Promise<AssertionReview> {
  const relay = nonzeroAddress.parse(options.relay);
  const assertionId = nonzeroHash.parse(options.assertionId);
  const expectedPolicyHash = nonzeroHash.parse(options.expectedPolicyHash);
  const fromBlock = uint.parse(options.fromBlock);
  const output: AssertionReview = {
    version: 1,
    status: "unavailable",
    safeToApprove: false,
    sourceAuthenticity: "not_verified",
    rulesDocument: "not_verified",
    relay,
    assertionId,
    expectedPolicyHash,
    fromBlock: fromBlock.toString(),
    checks: Object.fromEntries(checkNames.map((name) => [name, { status: "not_checked" }])) as Record<
      CheckName,
      Check
    >,
    limitations: [
      "This command never approves, disputes, signs or sends a transaction. Every result requires human review of the claim and dispute deadline.",
      "External source content and the rules document are not downloaded or authenticated. Matching arithmetic and a complete log do not establish truthful market results, prices, holdings, fees, reserves, streaks or builder fills.",
      "Candidate completeness, cutoff observations and publisher censorship remain unverified. Receipt signatures do not establish nonce uniqueness in other weeks.",
      "Chain state and finality rely on the selected Base RPC. Challenge status describes the checked block and can change immediately; this is not a continuous watcher.",
      "UMA governance, oracle economics, CCIP delivery and destination custody are outside these checks. No holder lock or independent source authenticity is established.",
    ],
  };
  let current: CheckName = "archiveSchema";
  const check = async <T>(name: CheckName, action: () => T | Promise<T>): Promise<T> => {
    current = name;
    const value = await action();
    output.checks[name] = { status: "passed" };
    return value;
  };
  try {
    const archive = await check("archiveSchema", () => parseAssertionArchive(bytes));
    const block = await check("chainSnapshot", async () => {
      const [chainId, finalized] = await Promise.all([
        client.getChainId(),
        client.getBlock({ blockTag: "finalized" }),
      ]);
      requireReview(chainId === 8453, "The RPC is not Base mainnet.");
      requireReview(
        fromBlock <= finalized.number,
        "The event start block is later than the finalized block.",
      );
      output.block = {
        number: finalized.number.toString(),
        hash: finalized.hash,
        timestamp: finalized.timestamp.toString(),
      };
      return finalized;
    });
    const readRelay = (functionName: string, args?: readonly unknown[]) =>
      client.readContract({ address: relay, abi: RELAY_ABI, functionName, args, blockNumber: block.number });
    const config = await check("relayRuntime", async () => {
      const names = Object.keys(optimisticRelayConfigSchema.shape);
      const [values, code] = await Promise.all([
        Promise.all(names.map((name) => readRelay(name))),
        client.getCode({ address: relay, blockNumber: block.number }),
      ]);
      const config = optimisticRelayConfigSchema.parse(
        Object.fromEntries(names.map((name, index) => [name, values[index]])),
      );
      requireReview(
        code === optimisticRelayRuntime(config),
        "The relay bytecode is not the known immutable release.",
      );
      output.configuration = Object.fromEntries(
        Object.entries(config).map(([name, value]) => [
          name,
          typeof value === "bigint" ? value.toString() : value,
        ]),
      );
      return config;
    });
    await check("relayConfiguration", () => {
      requireReview(
        config.sourceChainId === 8453n &&
          config.destinationChainId === 4663n &&
          config.destinationSelector === 6180753054346818345n &&
          config.oracle === BASE_ORACLE &&
          config.currency === BASE_WETH &&
          config.router === BASE_ROUTER &&
          config.liveness === 172800n &&
          config.policyHash === expectedPolicyHash,
        "The relay differs from the Base-to-Robinhood UMA configuration, 48-hour window or trusted policy.",
      );
    });
    const proposal = await check("proposalEvent", async () => {
      const events: Awaited<ReturnType<typeof getProposals>> = [];
      const getProposals = (from: bigint, to: bigint) =>
        client.getLogs({
          address: relay,
          event: PROPOSED,
          args: { assertionId },
          fromBlock: from,
          toBlock: to,
          strict: true,
        });
      for (let from = fromBlock; from <= block.number; from += 2000n) {
        events.push(...(await getProposals(from, from + 1999n < block.number ? from + 1999n : block.number)));
        requireReview(events.length <= 1, "More than one matching proposal event was returned.");
      }
      requireReview(
        events.length === 1,
        "No matching proposal event exists in the explicit finalized range.",
      );
      const event = events[0]!;
      const [eventBlock, stored, report] = await Promise.all([
        client.getBlock({ blockNumber: event.blockNumber }),
        readRelay("proposals", [assertionId]),
        readRelay("proposalReports", [assertionId]),
      ]);
      requireReview(
        !event.removed &&
          event.blockHash === eventBlock.hash &&
          event.blockNumber >= fromBlock &&
          event.blockNumber <= block.number &&
          event.args.assertionId === assertionId,
        "The proposal event is not canonical within the requested range.",
      );
      const state = z.tuple([nonzeroHash, uint, z.boolean(), z.boolean()]).parse(stored);
      requireReview(
        event.args.statement === state[0] &&
          typeof report === "string" &&
          /^0x[0-9a-fA-F]{448}$/.test(report),
        "The proposal event, stored statement or report differs.",
      );
      output.evidence = {
        uri: event.args.evidenceUri,
        sha256: event.args.evidenceHash,
        bytes: bytes.byteLength,
      };
      return { event, eventBlock, state, report: report.toLowerCase() as Hex };
    });
    await check("archiveHash", () =>
      requireReview(
        sha256(bytes) === proposal.event.args.evidenceHash,
        "The exact local archive bytes do not match the proposal SHA-256.",
      ),
    );
    const assertion = await check("oracleAssertion", async () => {
      const [assertion, minimum] = await Promise.all([
        client.readContract({
          address: config.oracle,
          abi: ORACLE_ABI,
          functionName: "getAssertion",
          args: [assertionId],
          blockNumber: block.number,
        }),
        client.readContract({
          address: config.oracle,
          abi: ORACLE_ABI,
          functionName: "getMinimumBond",
          args: [config.currency],
          blockNumber: block.number,
        }),
      ]);
      const escalation = assertion.escalationManagerSettings;
      requireReview(
        !escalation.arbitrateViaEscalationManager &&
          !escalation.discardOracle &&
          !escalation.validateDisputers &&
          escalation.assertingCaller.toLowerCase() === relay &&
          escalation.escalationManager === zeroAddress &&
          assertion.asserter.toLowerCase() === proposal.event.args.asserter.toLowerCase() &&
          assertion.currency.toLowerCase() === config.currency &&
          assertion.identifier === IDENTIFIER &&
          assertion.domainId === zeroHash &&
          assertion.callbackRecipient === zeroAddress &&
          assertion.assertionTime === proposal.eventBlock.timestamp &&
          assertion.expirationTime - assertion.assertionTime === config.liveness &&
          assertion.bond === proposal.event.args.bond &&
          assertion.bond >= config.minimumBond &&
          (!proposal.state[2] || assertion.settled) &&
          (!proposal.state[3] || (proposal.state[2] && assertion.settlementResolution)),
        "The oracle assertion does not match the relay proposal or its UMA trust configuration.",
      );
      output.assertion = {
        asserter: assertion.asserter,
        bondWei: assertion.bond.toString(),
        currentMinimumBondWei: minimum.toString(),
        assertedAt: assertion.assertionTime.toString(),
        expiresAt: assertion.expirationTime.toString(),
        disputedBy: assertion.disputer === zeroAddress ? null : assertion.disputer,
        settled: assertion.settled,
        resolution: assertion.settled ? assertion.settlementResolution : null,
        relayFinalized: proposal.state[2],
        relayAccepted: proposal.state[3],
        challengeAtCheckedBlock: assertion.settled
          ? "settled"
          : assertion.disputer !== zeroAddress
            ? "disputed"
            : block.timestamp < assertion.expirationTime
              ? "open"
              : "expired",
      };
      return assertion;
    });
    await check("oracleClaim", async () => {
      const [events, claim] = await Promise.all([
        client.getLogs({
          address: config.oracle,
          event: ASSERTION_MADE,
          args: { assertionId },
          fromBlock: proposal.event.blockNumber,
          toBlock: proposal.event.blockNumber,
          strict: true,
        }),
        readRelay("claim", [
          proposal.report,
          proposal.event.args.evidenceHash,
          proposal.event.args.evidenceUri,
        ]),
      ]);
      requireReview(events.length === 1, "The oracle AssertionMade event is missing or duplicated.");
      const event = events[0]!;
      const a = event.args;
      requireReview(
        !event.removed &&
          event.blockHash === proposal.event.blockHash &&
          event.transactionHash === proposal.event.transactionHash &&
          event.logIndex < proposal.event.logIndex &&
          a.assertionId === assertionId &&
          a.claim === claim &&
          a.domainId === zeroHash &&
          a.asserter.toLowerCase() === assertion.asserter.toLowerCase() &&
          a.caller.toLowerCase() === relay &&
          a.callbackRecipient === zeroAddress &&
          a.escalationManager === zeroAddress &&
          a.expirationTime === assertion.expirationTime &&
          a.currency.toLowerCase() === config.currency &&
          a.bond === assertion.bond &&
          a.identifier === IDENTIFIER,
        "The actual UMA claim does not match the relay, report, evidence, rules and frozen input log.",
      );
    });
    const calculated = await check("settlement", () => {
      const calculated = verifyAssertionBundle(archive, config, expectedPolicyHash);
      const expected = calculated.review.proposal;
      requireReview(
        calculated.report === proposal.report &&
          expected.statement === proposal.state[0] &&
          BigInt(expected.weekSeconds) === proposal.state[1] &&
          assertion.bond >= BigInt(expected.totalWei),
        "The stored report, root, total, inputs hash, statement, week or bond differs from the calculation.",
      );
      output.settlement = {
        root: expected.root,
        totalWei: expected.totalWei,
        inputsHash: expected.inputsHash,
        statement: expected.statement,
        week: expected.week,
      };
      output.sourceReferences = archive.bundle.sources;
      return calculated;
    });
    await check("inputLog", async () => {
      requireReview(
        BigInt(archive.inputs.throughBlock) <= block.number,
        "The input archive extends beyond the checked assertion snapshot.",
      );
      try {
        output.inputLog = await verifyInputEvidenceRpc(client, archive.inputs);
      } catch (error) {
        if (error instanceof InputEvidenceError || error instanceof z.ZodError)
          throw new ReviewFailure("The finalized input log, complete reveals, timing or signatures differ.");
        throw error;
      }
      const round = await client.readContract({
        address: config.inputLog,
        abi: rewards.contracts.RewardInputLog.abi as Abi,
        functionName: "rounds",
        args: [BigInt(calculated.review.proposal.weekSeconds)],
        blockNumber: block.number,
      });
      const actual = z.tuple([nonzeroHash, hash, uint]).parse(round);
      requireReview(
        actual[0] === output.inputLog.commitments.cardHash &&
          actual[1] === output.inputLog.commitments.head &&
          actual[2].toString() === output.inputLog.commitments.count,
        "The assertion snapshot has a different input card, head or count.",
      );
    });
    await check("stableSnapshot", async () =>
      requireReview(
        (await client.getBlock({ blockNumber: block.number })).hash === block.hash,
        "The finalized assertion block changed during verification.",
      ),
    );
    output.status = "review_required";
  } catch (error) {
    const invalid = error instanceof ReviewFailure || error instanceof z.ZodError;
    output.status = invalid ? "checks_failed" : "unavailable";
    output.checks[current] = {
      status: invalid ? "failed" : "unavailable",
      detail:
        error instanceof ReviewFailure
          ? error.message
          : error instanceof z.ZodError
            ? "The supplied archive or onchain data has an invalid shape."
            : "The check could not be completed. Inspect the selected RPC and local archive; no approval is implied.",
    };
  }
  return output;
}
