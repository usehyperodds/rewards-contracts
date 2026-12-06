export const FORECAST_TIME_PAST_S = 600;
export const FORECAST_TIME_FUTURE_S = 120;

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = SECP256K1_N / 2n;

/**
 * A 65-byte signature as the record writes it: lowercase, `v` 27 or 28. Null when it isn't 65 bytes,
 * its `v` isn't 0, 1, 27 or 28, or its `s` is in the upper half of the curve order.
 */
export function canonicalSignature(signature: string): string | null {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return null;
  const hex = signature.slice(2).toLowerCase();
  const s = BigInt(`0x${hex.slice(64, 128)}`);
  if (s === 0n || s > HALF_N) return null;
  const v = Number.parseInt(hex.slice(128), 16);
  const v27 = v < 2 ? v + 27 : v;
  if (v27 !== 27 && v27 !== 28) return null;
  return `0x${hex.slice(0, 128)}${v27.toString(16)}`;
}
