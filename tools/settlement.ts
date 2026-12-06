import {
  CARD_PER_CATEGORY,
  capShares,
  LINE_MAX_BPS,
  LINE_MIN_BPS,
  MIN_PRICE_SWAPS,
  MIN_QUALIFYING,
  minHoldingWei,
  PAYOUT_METHOD,
  PAYOUT_SHARE_BPS,
  priceFraction,
  scoreWeek,
  streakBoost,
  useBoost,
  weekStartMs,
} from "./payout";
import {
  type Address,
  concatHex,
  encodeAbiParameters,
  type Hex,
  keccak256,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { z } from "zod";

const UINT256_MAX = (1n << 256n) - 1n;
const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform((value) => value.toLowerCase() as Address)
  .refine((value) => value !== zeroAddress, "The zero address is not a recipient.");
const hash = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .transform((value) => value.toLowerCase() as Hex);
const commitment = hash.refine((value) => value !== zeroHash, "A nonzero commitment is required.");
const wei = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .max(78)
  .refine((value) => BigInt(value) <= UINT256_MAX);
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const bps = z.number().int().min(0).max(100_000);
const numberText = z
  .string()
  .max(64)
  .refine((value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 && String(parsed) === value;
  }, "Use the published number's canonical decimal string.");
const positiveNumberText = numberText.refine((value) => Number(value) > 0);
const week = z.string().refine((value) => weekStartMs(value) !== null, "The week must name a Monday.");
const archive = z.strictObject({
  uri: z
    .string()
    .max(2048)
    .refine((value) => {
      try {
        const url = new URL(value);
        return (
          ["https:", "ipfs:", "ar:"].includes(url.protocol) &&
          !!url.hostname &&
          !url.username &&
          !url.password
        );
      } catch {
        return false;
      }
    }, "An archived public source URI is required."),
  sha256: commitment,
});

export const settlementPolicySchema = z.strictObject({
  method: z.literal(PAYOUT_METHOD),
  token: address,
  feeWallet: address,
  builder: address.nullable(),
  minHoldingUsd: positiveNumberText,
  holderShareBps: z.literal(PAYOUT_SHARE_BPS),
  minimumQualifying: z.literal(MIN_QUALIFYING),
  cardSize: z.number().int().min(1).max(50),
  cardPerCategory: z.literal(CARD_PER_CATEGORY),
  cardPerDay: z.number().int().min(1).max(50),
  cardMinLeadSeconds: integer,
  lineCloseSeconds: z.literal(3600),
  priceWindowSeconds: z.literal(604800),
  priceFallbackSeconds: z.literal(86400),
  minimumPriceSwaps: z.literal(MIN_PRICE_SWAPS),
  tiersBps: z.tuple([bps, bps, bps]),
  capHoldingBps: z.number().int().min(1).max(10_000),
  streakStepBps: z.number().int().min(0).max(10_000),
  streakMaxBps: z.number().int().min(10_000).max(100_000),
  useSteps: z.array(z.strictObject({ usd: positiveNumberText, bps: bps.min(10_000) })).max(100),
  excluded: z.array(address).max(10_000),
});

export const settlementBundleSchema = z.strictObject({
  version: z.literal(1),
  chainId: integer.min(1),
  vault: address,
  week,
  policyHash: commitment,
  policy: settlementPolicySchema,
  minHoldingWei: wei,
  price: z.strictObject({ tokenEth: positiveNumberText, ethUsd: positiveNumberText }),
  funding: z.strictObject({ creatorFeeEthWei: wei, payoutEthWei: wei, reserveEthWei: wei, poolEthWei: wei }),
  blocks: z.strictObject({ published: integer, lastClose: integer, through: integer }),
  card: z
    .array(
      z.strictObject({
        outcome: z.number().int().min(0).max(0xffffffff),
        closeBps: z.number().int().min(0).max(10_000).nullable(),
        outcomeBps: z.union([z.literal(0), z.literal(10_000)]).nullable(),
      }),
    )
    .max(50),
  holders: z
    .array(
      z.strictObject({
        holder: address,
        holdingWei: wei,
        lines: z
          .array(
            z.strictObject({
              outcome: z.number().int().min(0).max(0xffffffff),
              probabilityBps: z.number().int().min(LINE_MIN_BPS).max(LINE_MAX_BPS),
            }),
          )
          .max(50),
        streakWeeks: integer,
        streakBps: bps,
        volumeUsd: numberText,
        useBps: bps,
      }),
    )
    .max(100_000),
  sources: z.strictObject({
    card: archive,
    forecasts: archive,
    holdings: archive,
    results: archive,
    prices: archive,
    builderFills: archive,
    fees: archive,
    reserve: archive,
  }),
});

export type SettlementPolicy = z.infer<typeof settlementPolicySchema>;
export type SettlementBundle = z.infer<typeof settlementBundleSchema>;

const SEMANTICS = {
  method: PAYOUT_METHOD,
  minimumLines: "ceil(scoredMarkets / 2)",
  missingLineSkill: "zero; mean denominator is every scored market",
  skill: "(closeBps - resultBps)^2 - (lineBps - resultBps)^2",
  ranking: "descending skill; equal skills take the best rank in their group",
  tiers: "top if 3*rank < count; middle if 3*rank < 2*count; otherwise bottom",
  holding: "minimum after every transfer from publication block through last scored close block",
  streak: "consecutive prior card windows at or above each window's published minimum",
  volume: "builder fills summed as Number(px)*Number(sz), then Math.round(usd*100)/100",
  minimum: "ceil(Number((usd/(tokenEth*ethUsd)).toFixed(6))) whole tokens",
  price: "published IEEE-754 number; caps use its shortest round-trip decimal as an exact fraction",
  allocation: "floor(pool*weight/sum(weights)); apply each cap independently; never redistribute excess",
  merkle: "double-hashed ABI leaves; sorted leaves and pairs; promote an unpaired node",
} as const;

export const SETTLEMENT_TYPEHASH = keccak256(
  toHex(
    "RewardSettlement(uint256 chainId,address vault,bytes32 policyHash,uint64 week,bytes32 root,uint256 total,bytes32 inputsHash)",
  ),
);

/** Sorted object keys and normalized array order make the archived commitment reproducible. */
export function canonicalSettlementJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalSettlementJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      throw new Error("Settlement commitments require plain JSON objects.");
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalSettlementJson(entry)}`)
      .join(",")}}`;
  }
  if (
    (value !== null && !["string", "number", "boolean"].includes(typeof value)) ||
    (typeof value === "number" && !Number.isFinite(value))
  ) {
    throw new Error("Settlement commitments require JSON values.");
  }
  return JSON.stringify(value);
}

function unique(values: readonly (string | number)[], label: string) {
  if (new Set(values).size !== values.length) throw new Error(`Duplicate ${label}.`);
}

function normalizePolicy(input: unknown): SettlementPolicy {
  const policy = settlementPolicySchema.parse(input);
  unique(policy.excluded, "excluded address");
  unique(
    policy.useSteps.map((step) => Number(step.usd)),
    "trading threshold",
  );
  policy.excluded.sort();
  policy.useSteps.sort((a, b) => Number(a.usd) - Number(b.usd));
  return policy;
}

export function settlementPolicyHash(input: unknown): Hex {
  return keccak256(
    toHex(canonicalSettlementJson({ semantics: SEMANTICS, settings: normalizePolicy(input) })),
  );
}

export function settlementLeaf(
  chainId: number,
  vault: Address,
  weekSeconds: bigint,
  holder: Address,
  amount: bigint,
): Hex {
  const inner = keccak256(
    encodeAbiParameters(
      [
        { type: "uint256" },
        { type: "address" },
        { type: "uint64" },
        { type: "address" },
        { type: "uint256" },
      ],
      [BigInt(chainId), vault, weekSeconds, holder, amount],
    ),
  );
  return keccak256(inner);
}

function pair(a: Hex, b: Hex): Hex {
  return keccak256(concatHex(a < b ? [a, b] : [b, a]));
}

function claimTree(claims: { holder: Address; amountWei: string; leaf: Hex }[]) {
  const sorted = [...claims].sort((a, b) => (a.leaf < b.leaf ? -1 : a.leaf > b.leaf ? 1 : 0));
  if (sorted.length === 0) return { root: zeroHash, claims: [] };
  const levels: Hex[][] = [sorted.map((claim) => claim.leaf)];
  while (levels.at(-1)!.length > 1) {
    const level = levels.at(-1)!;
    const next: Hex[] = [];
    for (let i = 0; i < level.length; i += 2)
      next.push(level[i + 1] ? pair(level[i]!, level[i + 1]!) : level[i]!);
    levels.push(next);
  }
  return {
    root: levels.at(-1)![0]!,
    claims: sorted
      .map((claim, index) => {
        const proof: Hex[] = [];
        let position = index;
        for (const level of levels.slice(0, -1)) {
          const sibling = level[position % 2 === 0 ? position + 1 : position - 1];
          if (sibling) proof.push(sibling);
          position = Math.floor(position / 2);
        }
        return { ...claim, proof };
      })
      .sort((a, b) => (a.holder < b.holder ? -1 : 1)),
  };
}

/** Recomputes arithmetic only. The caller must independently obtain the expected deployed policy hash. */
export function recomputeSettlement(input: unknown, expectedPolicyHash: Hex) {
  const bundle = settlementBundleSchema.parse(input);
  bundle.policy = normalizePolicy(bundle.policy);
  const policyHash = settlementPolicyHash(bundle.policy);
  if (policyHash !== bundle.policyHash || policyHash !== commitment.parse(expectedPolicyHash)) {
    throw new Error("The bundle does not match the independently expected policy hash.");
  }
  const policy = bundle.policy;
  unique(
    bundle.card.map((market) => market.outcome),
    "card market",
  );
  unique(
    bundle.holders.map((holder) => holder.holder),
    "holder address",
  );
  if (bundle.blocks.published > bundle.blocks.lastClose || bundle.blocks.lastClose > bundle.blocks.through) {
    throw new Error("The holding and fee block windows are inconsistent.");
  }
  if (bundle.card.some((market) => (market.closeBps === null) !== (market.outcomeBps === null))) {
    throw new Error("A scored market requires both its close and binary result.");
  }
  const minimum = minHoldingWei(
    Number(policy.minHoldingUsd),
    Number(bundle.price.tokenEth),
    Number(bundle.price.ethUsd),
  );
  if (minimum !== BigInt(bundle.minHoldingWei))
    throw new Error("The published minimum does not match its price inputs.");
  const funding = bundle.funding;
  if (
    BigInt(funding.payoutEthWei) !==
      (BigInt(funding.creatorFeeEthWei) * BigInt(policy.holderShareBps)) / 10_000n ||
    BigInt(funding.poolEthWei) !== BigInt(funding.payoutEthWei) + BigInt(funding.reserveEthWei)
  ) {
    throw new Error("The holder pool does not match its fee share and reserve.");
  }
  const markets = new Set(bundle.card.map((market) => market.outcome));
  if (bundle.card.length > policy.cardSize) throw new Error("The card exceeds its published size.");
  const useSteps = policy.useSteps.map((step) => ({ usd: Number(step.usd), bps: step.bps }));
  for (const holder of bundle.holders) {
    if (holder.holder === bundle.vault) throw new Error("The vault cannot receive its own reward.");
    unique(
      holder.lines.map((line) => line.outcome),
      "holder line",
    );
    if (holder.lines.some((line) => !markets.has(line.outcome)))
      throw new Error("A holder line names a market outside the card.");
    if (holder.streakBps !== streakBoost(holder.streakWeeks, policy.streakStepBps, policy.streakMaxBps)) {
      throw new Error("A holding-streak boost does not match the declared weeks.");
    }
    const volume = Number(holder.volumeUsd);
    if (volume !== Math.round(volume * 100) / 100)
      throw new Error("Builder volume must use the published two-decimal rounding.");
    if (
      (!policy.builder && Number(holder.volumeUsd) !== 0) ||
      holder.useBps !== useBoost(Number(holder.volumeUsd), useSteps)
    ) {
      throw new Error("A trading boost does not match the declared builder volume.");
    }
    holder.lines.sort((a, b) => a.outcome - b.outcome);
  }
  bundle.card.sort((a, b) => a.outcome - b.outcome);
  bundle.holders.sort((a, b) => (a.holder < b.holder ? -1 : 1));
  const score = scoreWeek(
    bundle.card,
    bundle.holders.map((holder) => ({
      holder: holder.holder,
      holding: BigInt(holder.holdingWei),
      lines: new Map(holder.lines.map((line) => [line.outcome, line.probabilityBps])),
      streakBps: holder.streakBps,
      useBps: holder.useBps,
    })),
    {
      minHolding: minimum,
      tiersBps: policy.tiersBps,
      excluded: new Set([...policy.excluded, policy.feeWallet]),
    },
  );
  const capped = capShares(
    BigInt(funding.poolEthWei),
    score.holders.map((holder) => ({
      weight: holder.weight,
      holding: holder.holding,
      boost: BigInt(holder.streakBps) * BigInt(holder.useBps),
    })),
    { tokenEth: Number(bundle.price.tokenEth), holdingBps: policy.capHoldingBps },
  );
  const weekSeconds = BigInt((weekStartMs(bundle.week) as number) / 1000);
  const allocations = score.holders.map((holder, index) => ({
    holder: holder.holder as Address,
    amountWei: capped.shares[index]!.eth.toString(),
    uncappedWei: capped.shares[index]!.uncapped.toString(),
    capped: capped.shares[index]!.capped,
    qualifies: holder.qualifies,
    reason: holder.reason,
    skillUnits: holder.skillUnits,
    tier: holder.tier,
    weight: holder.weight.toString(),
  }));
  const tree = claimTree(
    allocations
      .filter((allocation) => BigInt(allocation.amountWei) > 0)
      .map((allocation) => ({
        holder: allocation.holder,
        amountWei: allocation.amountWei,
        leaf: settlementLeaf(
          bundle.chainId,
          bundle.vault,
          weekSeconds,
          allocation.holder,
          BigInt(allocation.amountWei),
        ),
      })),
  );
  const inputsHash = keccak256(toHex(canonicalSettlementJson(bundle)));
  const statement = keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
        { type: "bytes32" },
        { type: "uint64" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "bytes32" },
      ],
      [
        SETTLEMENT_TYPEHASH,
        BigInt(bundle.chainId),
        bundle.vault,
        policyHash,
        weekSeconds,
        tree.root,
        capped.eth,
        inputsHash,
      ],
    ),
  );
  const fraction = priceFraction(Number(bundle.price.tokenEth));
  return {
    version: 1 as const,
    arithmetic: "recomputed_from_supplied_inputs" as const,
    authenticity: "not_established" as const,
    completeness: "not_established" as const,
    policyAnchor: "caller_supplied_expected_hash" as const,
    scope:
      "No source bytes, forecast timing, inclusion, holdings history or external market data were authenticated. Source hashes are declared commitments only. This calculation is not permission to sign.",
    inputs: bundle,
    proposal: {
      chainId: bundle.chainId,
      vault: bundle.vault,
      week: bundle.week,
      weekSeconds: weekSeconds.toString(),
      policyHash,
      inputsHash,
      root: tree.root,
      totalWei: capped.eth.toString(),
      statement,
      claims: tree.claims.map(({ holder, amountWei }) => ({ holder, amountWei })),
    },
    qualifying: score.qualifying,
    rolled: score.rolled,
    scoredMarkets: score.scoredMarkets,
    minLines: score.minLines,
    reserveAfterWei: capped.remainder.toString(),
    priceFraction: { numerator: fraction.num.toString(), denominator: fraction.den.toString() },
    allocations,
    claims: tree.claims,
  };
}

export type SettlementReview = ReturnType<typeof recomputeSettlement>;

const proposalSchema = z.strictObject({
  chainId: integer.min(1),
  vault: address,
  week,
  weekSeconds: wei,
  policyHash: commitment,
  inputsHash: commitment,
  root: hash,
  totalWei: wei,
  statement: commitment,
  claims: z
    .array(z.strictObject({ holder: address, amountWei: wei.refine((value) => BigInt(value) > 0n) }))
    .max(100_000),
});

export function compareSettlementProposal(review: SettlementReview, input: unknown) {
  const proposal = proposalSchema.parse(input);
  unique(
    proposal.claims.map((claim) => claim.holder),
    "proposed holder",
  );
  proposal.claims.sort((a, b) => (a.holder < b.holder ? -1 : 1));
  const differences = (Object.keys(review.proposal) as (keyof typeof review.proposal)[]).filter(
    (key) => canonicalSettlementJson(review.proposal[key]) !== canonicalSettlementJson(proposal[key]),
  );
  return { matches: differences.length === 0, differences };
}
