import { describe, expect, test } from "bun:test";
import { type Address, concatHex, type Hex, keccak256, zeroHash } from "viem";
import {
  compareSettlementProposal,
  recomputeSettlement,
  type SettlementBundle,
  type SettlementPolicy,
  settlementLeaf,
  settlementPolicyHash,
} from "../tools/settlement";

const address = (value: number): Address => `0x${value.toString(16).padStart(40, "0")}`;
const ALICE = address(0xa11ce);
const BOB = address(0xb0b);
const CAROL = address(0xcafe);
const VAULT = address(1000);
const ETHER = 10n ** 18n;
const HASH = `0x${"01".repeat(32)}` as Hex;

function fixture(): SettlementBundle {
  const policy: SettlementPolicy = {
    method: "payout-v3",
    token: address(2000),
    feeWallet: address(3000),
    builder: address(4000),
    minHoldingUsd: "100",
    holderShareBps: 5000,
    minimumQualifying: 3,
    cardSize: 10,
    cardPerCategory: 3,
    cardPerDay: 2,
    cardMinLeadSeconds: 86400,
    lineCloseSeconds: 3600,
    priceWindowSeconds: 604800,
    priceFallbackSeconds: 86400,
    minimumPriceSwaps: 24,
    tiersBps: [15_000, 10_000, 5000],
    capHoldingBps: 1000,
    streakStepBps: 1000,
    streakMaxBps: 15_000,
    useSteps: [
      { usd: "100", bps: 15_000 },
      { usd: "1000", bps: 20_000 },
    ],
    excluded: [],
  };
  const source = (name: string) => ({ uri: `https://example.invalid/rewards/${name}.json`, sha256: HASH });
  return {
    version: 1,
    chainId: 4663,
    vault: VAULT,
    week: "2026-12-07",
    policyHash: settlementPolicyHash(policy),
    policy,
    minHoldingWei: (100n * ETHER).toString(),
    price: { tokenEth: "0.01", ethUsd: "100" },
    funding: { creatorFeeEthWei: "2000", payoutEthWei: "1000", reserveEthWei: "0", poolEthWei: "1000" },
    blocks: { published: 100, lastClose: 200, through: 300 },
    card: [{ outcome: 1, closeBps: 5000, outcomeBps: 10_000 }],
    holders: [ALICE, BOB, CAROL].map((holder, index) => ({
      holder,
      holdingWei: (100n * ETHER).toString(),
      lines: [{ outcome: 1, probabilityBps: [9000, 5000, 1000][index]! }],
      streakWeeks: 0,
      streakBps: 10_000,
      volumeUsd: "0",
      useBps: 10_000,
    })),
    sources: {
      card: source("card"),
      forecasts: source("forecasts"),
      holdings: source("holdings"),
      results: source("results"),
      prices: source("prices"),
      builderFills: source("builder-fills"),
      fees: source("fees"),
      reserve: source("reserve"),
    },
  };
}

function foldProof(leaf: Hex, proof: Hex[]) {
  return proof.reduce(
    (value, sibling) => keccak256(concatHex(value < sibling ? [value, sibling] : [sibling, value])),
    leaf,
  );
}

describe("independent payout calculation", () => {
  test("preserves rank weights, wei rounding and the unpaid reserve", () => {
    const bundle = fixture();
    const review = recomputeSettlement(bundle, bundle.policyHash);
    expect(review.allocations.map(({ holder, amountWei, tier }) => ({ holder, amountWei, tier }))).toEqual([
      { holder: ALICE, amountWei: "500", tier: "top" },
      { holder: BOB, amountWei: "333", tier: "middle" },
      { holder: CAROL, amountWei: "166", tier: "bottom" },
    ]);
    expect(review.proposal.totalWei).toBe("999");
    expect(review.reserveAfterWei).toBe("1");
    expect(review.priceFraction).toEqual({ numerator: "1", denominator: "100" });
    expect(review.arithmetic).toBe("recomputed_from_supplied_inputs");
    expect(review.authenticity).toBe("not_established");
    expect(review.completeness).toBe("not_established");
    expect(compareSettlementProposal(review, review.proposal)).toEqual({ matches: true, differences: [] });
  });

  test("every proof verifies with the vault's sorted-pair algorithm, including an odd leaf", () => {
    const bundle = fixture();
    const review = recomputeSettlement(bundle, bundle.policyHash);
    for (const claim of review.claims) {
      expect(foldProof(claim.leaf, claim.proof)).toBe(review.proposal.root);
      const changed = settlementLeaf(
        bundle.chainId,
        bundle.vault,
        1796601600n,
        claim.holder,
        BigInt(claim.amountWei) + 1n,
      );
      expect(foldProof(changed, claim.proof)).not.toBe(review.proposal.root);
    }
    expect(new Set(review.claims.map((claim) => claim.proof.length))).toEqual(new Set([1, 2]));
    // Independent Foundry cast ABI/keccak vector for the Solidity leaf encoding.
    expect(settlementLeaf(4663, VAULT, 1796601600n, ALICE, 500n)).toBe(
      "0x511141f87ae4ce7a58608da0a634a681c4271eb7dbcdeac3208eea12ed0b64c4",
    );
  });

  test("a single positive claim needs no siblings and zero distributions use a zero root", () => {
    const bundle = fixture();
    bundle.funding = { creatorFeeEthWei: "4", payoutEthWei: "2", reserveEthWei: "0", poolEthWei: "2" };
    const one = recomputeSettlement(bundle, bundle.policyHash);
    expect(one.claims).toHaveLength(1);
    expect(one.claims[0]!.proof).toEqual([]);
    expect(one.proposal.root).toBe(one.claims[0]!.leaf);
    bundle.funding = { creatorFeeEthWei: "2", payoutEthWei: "1", reserveEthWei: "0", poolEthWei: "1" };
    const none = recomputeSettlement(bundle, bundle.policyHash);
    expect(none.qualifying).toBe(3);
    expect(none.rolled).toBe(false);
    expect(none.claims).toEqual([]);
    expect(none.proposal.root).toBe(zeroHash);
    expect(none.proposal.totalWei).toBe("0");
    expect(none.reserveAfterWei).toBe("1");
  });

  test("input order and address case do not change the commitments", () => {
    const bundle = fixture();
    bundle.card.push({ outcome: 2, closeBps: 5000, outcomeBps: 10_000 });
    for (const holder of bundle.holders)
      holder.lines.push({ outcome: 2, probabilityBps: holder.lines[0]!.probabilityBps });
    const expected = recomputeSettlement(bundle, bundle.policyHash);
    bundle.card.reverse();
    bundle.holders.reverse();
    bundle.policy.useSteps.reverse();
    for (const holder of bundle.holders) {
      holder.holder = `0x${holder.holder.slice(2).toUpperCase()}`;
      holder.lines.reverse();
    }
    expect(recomputeSettlement(bundle, bundle.policyHash)).toEqual(expected);
  });

  test("caps each wallet independently without reallocating the excess", () => {
    const bundle = fixture();
    bundle.funding = {
      creatorFeeEthWei: String(6n * ETHER),
      payoutEthWei: String(3n * ETHER),
      reserveEthWei: "0",
      poolEthWei: String(3n * ETHER),
    };
    const review = recomputeSettlement(bundle, bundle.policyHash);
    expect(review.allocations.map((allocation) => allocation.amountWei)).toEqual([
      String(ETHER / 10n),
      String(ETHER / 10n),
      String(ETHER / 10n),
    ]);
    expect(review.proposal.totalWei).toBe(String((3n * ETHER) / 10n));
    expect(review.reserveAfterWei).toBe(String((27n * ETHER) / 10n));
  });

  test("holding and trading boosts affect the existing weights", () => {
    const bundle = fixture();
    Object.assign(bundle.holders[0]!, {
      streakWeeks: 2,
      streakBps: 12_000,
      volumeUsd: "100",
      useBps: 15_000,
    });
    const review = recomputeSettlement(bundle, bundle.policyHash);
    expect(review.allocations.map((allocation) => allocation.amountWei)).toEqual(["642", "238", "119"]);
    expect(review.reserveAfterWei).toBe("1");
  });

  test("fewer than three eligible holders rolls the whole pool forward", () => {
    const bundle = fixture();
    bundle.holders[2]!.holdingWei = "0";
    const review = recomputeSettlement(bundle, bundle.policyHash);
    expect(review.qualifying).toBe(2);
    expect(review.rolled).toBe(true);
    expect(review.proposal.root).toBe(zeroHash);
    expect(review.proposal.totalWei).toBe("0");
    expect(review.claims).toEqual([]);
    expect(review.reserveAfterWei).toBe("1000");
  });

  test("the fee wallet is excluded even when it is absent from the additional exclusion list", () => {
    const bundle = fixture();
    bundle.holders[0]!.holder = bundle.policy.feeWallet;
    const review = recomputeSettlement(bundle, bundle.policyHash);
    expect(
      review.allocations.find((allocation) => allocation.holder === bundle.policy.feeWallet)?.reason,
    ).toBe("excluded");
    expect(review.qualifying).toBe(2);
  });

  test("ties receive the best tier in their equal-score group", () => {
    const bundle = fixture();
    for (const holder of bundle.holders) holder.lines[0]!.probabilityBps = 9000;
    const review = recomputeSettlement(bundle, bundle.policyHash);
    expect(review.allocations.map((allocation) => allocation.tier)).toEqual(["top", "top", "top"]);
    expect(review.allocations.map((allocation) => allocation.amountWei)).toEqual(["333", "333", "333"]);
  });

  test("domain changes invalidate both claims and the settlement statement", () => {
    const bundle = fixture();
    const first = recomputeSettlement(bundle, bundle.policyHash);
    for (const changed of [
      { ...bundle, chainId: 4664 },
      { ...bundle, vault: address(1001) },
      { ...bundle, week: "2026-12-14" },
    ]) {
      const review = recomputeSettlement(changed, bundle.policyHash);
      expect(review.proposal.root).not.toBe(first.proposal.root);
      expect(review.proposal.statement).not.toBe(first.proposal.statement);
    }
  });

  test("changed provenance changes the commitment without pretending to authenticate it", () => {
    const bundle = fixture();
    const first = recomputeSettlement(bundle, bundle.policyHash);
    bundle.sources.forecasts.sha256 = `0x${"02".repeat(32)}`;
    const changed = recomputeSettlement(bundle, bundle.policyHash);
    expect(changed.proposal.inputsHash).not.toBe(first.proposal.inputsHash);
    expect(changed.proposal.statement).not.toBe(first.proposal.statement);
    expect(changed.proposal.root).toBe(first.proposal.root);
    expect(changed.authenticity).toBe("not_established");
  });

  test("a publisher cannot silently replace the expected policy", () => {
    const bundle = fixture();
    const expected = bundle.policyHash;
    bundle.policy.capHoldingBps = 5000;
    bundle.policyHash = settlementPolicyHash(bundle.policy);
    expect(() => recomputeSettlement(bundle, expected)).toThrow("independently expected policy");
  });

  const invalid: [string, (bundle: SettlementBundle) => void][] = [
    [
      "duplicate holder in different case",
      (bundle) => {
        bundle.holders[1]!.holder = `0x${ALICE.slice(2).toUpperCase()}`;
      },
    ],
    [
      "duplicate market",
      (bundle) => {
        bundle.card.push({ ...bundle.card[0]! });
      },
    ],
    [
      "duplicate line",
      (bundle) => {
        bundle.holders[0]!.lines.push({ ...bundle.holders[0]!.lines[0]! });
      },
    ],
    [
      "off-card line",
      (bundle) => {
        bundle.holders[0]!.lines[0]!.outcome = 2;
      },
    ],
    [
      "unpaired result",
      (bundle) => {
        bundle.card[0]!.closeBps = null;
      },
    ],
    [
      "incorrect fee share",
      (bundle) => {
        bundle.funding.payoutEthWei = "1001";
      },
    ],
    [
      "incorrect reserve",
      (bundle) => {
        bundle.funding.reserveEthWei = "1";
      },
    ],
    [
      "incorrect minimum",
      (bundle) => {
        bundle.minHoldingWei = "1";
      },
    ],
    [
      "inflated streak",
      (bundle) => {
        bundle.holders[0]!.streakBps = 15_000;
      },
    ],
    [
      "inflated trading boost",
      (bundle) => {
        bundle.holders[0]!.useBps = 20_000;
      },
    ],
    [
      "unrounded volume",
      (bundle) => {
        bundle.holders[0]!.volumeUsd = "99.999";
      },
    ],
    [
      "noncanonical price",
      (bundle) => {
        bundle.price.tokenEth = "0.010";
      },
    ],
    [
      "impossible block order",
      (bundle) => {
        bundle.blocks.lastClose = 99;
      },
    ],
    [
      "non-Monday week",
      (bundle) => {
        bundle.week = "2026-12-08";
      },
    ],
    [
      "self-payment",
      (bundle) => {
        bundle.holders[0]!.holder = bundle.vault;
      },
    ],
    [
      "missing source commitment",
      (bundle) => {
        bundle.sources.forecasts.sha256 = zeroHash;
      },
    ],
  ];
  test.each(invalid)("rejects %s", (_, mutate) => {
    const bundle = fixture();
    mutate(bundle);
    expect(() => recomputeSettlement(bundle, bundle.policyHash)).toThrow();
  });

  test("proposed roots, amounts and recipients are checked against recomputed allocations", () => {
    const bundle = fixture();
    const review = recomputeSettlement(bundle, bundle.policyHash);
    const changed = structuredClone(review.proposal);
    changed.totalWei = "1000";
    changed.root = HASH;
    changed.claims[0]!.amountWei = "501";
    const result = compareSettlementProposal(review, changed);
    expect(result.matches).toBe(false);
    expect(result.differences).toEqual(["root", "totalWei", "claims"]);
    changed.claims[0]!.holder = changed.claims[1]!.holder;
    expect(() => compareSettlementProposal(review, changed)).toThrow("Duplicate proposed holder");
  });
});
