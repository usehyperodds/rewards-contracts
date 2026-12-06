import { useBoost } from "./payout";

type Fill = { user: string; time: number; px: number; sz: number };
type Step = { usd: number; bps: number };

export interface BuilderVolumeCertificate {
  volumeUsd: number;
  lowerUsd: number;
  upperUsd: number;
  centStable: boolean;
  useBps: number;
  boostStable: boolean;
  terms: number;
}

export class BuilderVolumeError extends Error {
  constructor(readonly code: "invalid" | "overflow") {
    super(`Builder volume certification failed: ${code}.`);
    this.name = "BuilderVolumeError";
  }
}

const bits = new DataView(new ArrayBuffer(8));
const HIDDEN = 1n << 52n;
const UNIT_ROUNDOFF_DENOMINATOR = 1n << 53n;
const MAX_UNITS = ((1n << 53n) - 1n) << 2045n;

// Every nonnegative binary64 value is an integer multiple of 2^-1074.
function units(value: number): bigint {
  bits.setFloat64(0, value);
  const word = bits.getBigUint64(0);
  const exponent = Number((word >> 52n) & 0x7ffn);
  const fraction = word & (HIDDEN - 1n);
  return exponent === 0 ? fraction : (HIDDEN | fraction) << BigInt(exponent - 1);
}

function endpoint(numerator: bigint, denominator: bigint, up: boolean): number {
  const quotient = numerator / denominator;
  const shift = BigInt(Math.max(0, quotient.toString(2).length - 53));
  let value = (quotient >> shift) << shift;
  if (up && value * denominator < numerator) value += 1n << shift;
  if (value > MAX_UNITS) throw new BuilderVolumeError("overflow");
  if (value < HIDDEN) {
    bits.setBigUint64(0, value);
  } else {
    const exponent = value.toString(2).length - 52;
    const significand = value >> BigInt(exponent - 1);
    bits.setBigUint64(0, (BigInt(exponent) << 52n) | (significand - HIDDEN));
  }
  return bits.getFloat64(0);
}

function rounded(value: number): number {
  const cents = value * 100;
  if (!Number.isFinite(cents)) throw new BuilderVolumeError("overflow");
  return Math.round(cents) / 100;
}

/**
 * Certifies any permutation of one wallet's complete weekly products. The canonical
 * Number calculation remains authoritative; the exact sum is only an error bound.
 */
export function certifyBuilderVolume(
  fills: readonly Fill[],
  wallet: string,
  from: number,
  to: number,
  steps: readonly Step[],
): BuilderVolumeCertificate {
  if (
    !Number.isFinite(from) ||
    !Number.isFinite(to) ||
    from > to ||
    steps.some((step) => !Number.isFinite(step.usd) || step.usd < 0 || !Number.isSafeInteger(step.bps))
  )
    throw new BuilderVolumeError("invalid");
  const holder = wallet.toLowerCase();
  let sum = 0;
  let exact = 0n;
  let terms = 0;
  for (const fill of fills) {
    if (fill.user.toLowerCase() !== holder || fill.time < from || fill.time >= to) continue;
    if (
      !Number.isFinite(fill.time) ||
      !Number.isFinite(fill.px) ||
      !Number.isFinite(fill.sz) ||
      fill.px < 0 ||
      fill.sz < 0
    )
      throw new BuilderVolumeError("invalid");
    const product = fill.px * fill.sz;
    sum += product;
    if (!Number.isFinite(sum)) throw new BuilderVolumeError("overflow");
    if (product === 0) continue;
    exact += units(product);
    terms++;
  }
  const volumeUsd = rounded(sum);
  let lowerUsd = volumeUsd;
  let upperUsd = volumeUsd;
  if (terms > 2) {
    const k = BigInt(terms - 1);
    const d = UNIT_ROUNDOFF_DENOMINATOR;
    if (2n * k >= d) throw new BuilderVolumeError("invalid");
    const denominator = d - k;
    const upper = exact * d;
    if (upper > MAX_UNITS * denominator) throw new BuilderVolumeError("overflow");

    // gamma_k = k*u/(1-k*u), u=2^-53. Positive subnormal additions are
    // exact; normal additions satisfy the relative bound. The upper bound
    // also excludes overflow for every partial sum of every permutation.
    const low = endpoint(exact * (d - 2n * k), denominator, false);
    const high = endpoint(upper, denominator, true);
    // Native multiply, Math.round (including ties), and divide are monotone.
    // Evaluating directed endpoints includes their binary64 rounding too.
    lowerUsd = rounded(low);
    upperUsd = rounded(high);
  }
  if (volumeUsd < lowerUsd || volumeUsd > upperUsd) throw new BuilderVolumeError("invalid");
  return {
    volumeUsd,
    lowerUsd,
    upperUsd,
    centStable: lowerUsd === upperUsd,
    useBps: useBoost(volumeUsd, steps),
    boostStable: useBoost(lowerUsd, steps) === useBoost(upperUsd, steps),
    terms,
  };
}
