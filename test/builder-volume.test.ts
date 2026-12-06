import { describe, expect, test } from "bun:test";
import { useBoost, volumeOf } from "../tools/payout";
import { BuilderVolumeError, certifyBuilderVolume } from "../tools/builder-volume";

const steps = [
  { usd: 100, bps: 11_000 },
  { usd: 1000, bps: 12_000 },
];
const fills = (values: number[]) => values.map((px) => ({ user: "holder", time: 1, px, sz: 1 }));
const certify = (values: number[], thresholds = steps) =>
  certifyBuilderVolume(fills(values), "holder", 0, 2, thresholds);

function* permutations<T>(values: readonly T[]): Generator<T[]> {
  if (values.length === 0) {
    yield [];
    return;
  }
  for (let i = 0; i < values.length; i++)
    for (const rest of permutations([...values.slice(0, i), ...values.slice(i + 1)]))
      yield [values[i]!, ...rest];
}

describe("builder volume certificate", () => {
  test("preserves wallet matching, half-open time ranges and native product rounding", () => {
    const rows = [
      { user: "HOLDER", time: 0, px: 0.1, sz: 0.2 },
      { user: "holder", time: 1, px: 0.3, sz: 0.7 },
      { user: "holder", time: 2, px: 1000, sz: 1 },
      { user: "other", time: 1, px: 1000, sz: 1 },
      { user: "holder", time: -1, px: 1000, sz: 1 },
    ];
    const result = certifyBuilderVolume(rows, "Holder", 0, 2, steps);
    expect(result.volumeUsd).toBe(volumeOf(rows, "holder", 0, 2));
    expect(result).toMatchObject({ volumeUsd: 0.23, terms: 2, centStable: true, boostStable: true });
    expect(certify([])).toMatchObject({ volumeUsd: 0, lowerUsd: 0, upperUsd: 0, terms: 0 });
  });

  test("one or two positive terms have no order ambiguity, including half-cent ties", () => {
    for (const values of [[99.995], [99.99, 0.005], [999.995, 0], [99.99, 0, 0.005, 0]]) {
      const result = certify(values);
      expect(result.centStable).toBe(true);
      expect(result.boostStable).toBe(true);
      expect(result.lowerUsd).toBe(result.volumeUsd);
      expect(result.upperUsd).toBe(result.volumeUsd);
      for (const order of permutations(values))
        expect(volumeOf(fills(order), "holder", 0, 2)).toBe(result.volumeUsd);
    }
  });

  test("rounds once for the complete week, not separately per day", () => {
    const rows = [
      { user: "holder", time: 1, px: 49.997, sz: 1 },
      { user: "holder", time: 86_400_001, px: 49.997, sz: 1 },
    ];
    const result = certifyBuilderVolume(rows, "holder", 0, 7 * 86_400_000, steps);
    expect(result).toMatchObject({ volumeUsd: 99.99, useBps: 10_000, boostStable: true });
    expect(volumeOf(rows, "holder", 0, 86_400_000) + volumeOf(rows, "holder", 86_400_000, 172_800_000)).toBe(
      100,
    );
  });

  test("allows unstable displayed cents when every ordering has the same boost", () => {
    const values = [1e14, 0.004, 0.004];
    const result = certify(values);
    const possible = new Set(
      [...permutations(values)].map((order) => volumeOf(fills(order), "holder", 0, 2)),
    );
    expect(possible.size).toBeGreaterThan(1);
    expect(result.centStable).toBe(false);
    expect(result.boostStable).toBe(true);
    expect(result.useBps).toBe(12_000);
    expect(result.volumeUsd).toBe(1e14);
    for (const volume of possible) {
      expect(volume).toBeGreaterThanOrEqual(result.lowerUsd);
      expect(volume).toBeLessThanOrEqual(result.upperUsd);
    }
  });

  test("detects a genuine permutation-dependent boost at a threshold", () => {
    const values = [99.99, 0.001, 0.0039999999999996635];
    const result = certify(values);
    const possible = new Set(
      [...permutations(values)].map((order) => volumeOf(fills(order), "holder", 0, 2)),
    );
    expect(possible).toEqual(new Set([99.99, 100]));
    expect(result).toMatchObject({ lowerUsd: 99.99, upperUsd: 100, centStable: false, boostStable: false });
    expect(new Set([...possible].map((volume) => useBoost(volume, steps))).size).toBe(2);
  });

  test("an inconclusive bound is not evidence that orders actually differ", () => {
    const values = [99.99, 0.0025, 0.0025];
    const result = certify(values);
    const observed = new Set(
      [...permutations(values)].map((order) => volumeOf(fills(order), "holder", 0, 2)),
    );
    expect(observed).toEqual(new Set([99.99]));
    expect(result.boostStable).toBe(false);
    expect(certify(values, []).boostStable).toBe(true);
  });

  test("includes gradual underflow and exact positive subnormal additions", () => {
    const values = [Number.MIN_VALUE, Number.MIN_VALUE * 3, 2 ** -1022];
    const result = certify(values);
    expect(result).toMatchObject({ volumeUsd: 0, lowerUsd: 0, upperUsd: 0, centStable: true, terms: 3 });
    const underflow = [{ user: "holder", time: 1, px: Number.MIN_VALUE, sz: 0.25 }];
    expect(certifyBuilderVolume(underflow, "holder", 0, 2, steps)).toMatchObject({ volumeUsd: 0, terms: 0 });
  });

  test("directed bounds survive a significand carry into the next binade", () => {
    const boundary = 2 ** 46;
    const values = [boundary - 0.03125, 1e-16, 1e-16, 1e-16];
    const result = certify(values);
    expect(result.upperUsd).toBe(boundary);
    expect(result.lowerUsd).toBeLessThan(result.volumeUsd);
    expect(result.boostStable).toBe(true);
    for (const order of permutations(values)) {
      const volume = volumeOf(fills(order), "holder", 0, 2);
      expect(volume).toBeGreaterThanOrEqual(result.lowerUsd);
      expect(volume).toBeLessThanOrEqual(result.upperUsd);
    }
  });

  test("bounds crossing the subnormal-normal boundary remain finite and nonnegative", () => {
    const boundary = 2 ** -1022;
    for (const first of [boundary - Number.MIN_VALUE, boundary, boundary + Number.MIN_VALUE]) {
      const values = [first, Number.MIN_VALUE, Number.MIN_VALUE];
      const result = certify(values);
      expect(result).toMatchObject({ volumeUsd: 0, lowerUsd: 0, upperUsd: 0, boostStable: true, terms: 3 });
      for (const order of permutations(values)) expect(volumeOf(fills(order), "holder", 0, 2)).toBe(0);
    }
  });

  test("encloses all permutations over mixed exponents and product rounding", () => {
    let seed = 0x431bb7;
    const random = () => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed / 2 ** 32;
    };
    const exponents = [-1074, -1022, -600, -50, -1, 0, 6, 9, 40, 300, 900];
    for (let sample = 0; sample < 64; sample++) {
      const rows = Array.from({ length: 6 }, () => ({
        user: "holder",
        time: 1,
        px: 2 ** exponents[Math.floor(random() * exponents.length)]! * (1 + random()),
        sz: random(),
      }));
      const result = certifyBuilderVolume(rows, "holder", 0, 2, steps);
      let minimum = Infinity;
      let maximum = 0;
      for (const order of permutations(rows)) {
        const volume = volumeOf(order, "holder", 0, 2);
        minimum = Math.min(minimum, volume);
        maximum = Math.max(maximum, volume);
      }
      expect(result.volumeUsd).toBe(volumeOf(rows, "holder", 0, 2));
      expect(result.lowerUsd).toBeLessThanOrEqual(minimum);
      expect(result.upperUsd).toBeGreaterThanOrEqual(maximum);
      if (result.centStable) expect(minimum).toBe(maximum);
      if (result.boostStable) {
        expect(useBoost(minimum, steps)).toBe(result.useBps);
        expect(useBoost(maximum, steps)).toBe(result.useBps);
      }
    }
  });

  test("rejects invalid products and overflow instead of certifying them", () => {
    for (const values of [
      [-1],
      [NaN],
      [Infinity],
      [Number.MAX_VALUE],
      [Number.MAX_VALUE / 2, Number.MAX_VALUE / 2],
    ])
      expect(() => certify(values)).toThrow(BuilderVolumeError);
    expect(() =>
      certifyBuilderVolume([{ user: "holder", time: 1, px: Number.MAX_VALUE, sz: 2 }], "holder", 0, 2, steps),
    ).toThrow(BuilderVolumeError);
    expect(() => certify([1], [{ usd: NaN, bps: 11_000 }])).toThrow(BuilderVolumeError);
  });
});
