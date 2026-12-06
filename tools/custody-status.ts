const ROBINHOOD_CHAIN = { rpcUrl: "https://rpc.mainnet.chain.robinhood.com", explorerUrl: "https://robinhoodchain.blockscout.com" };
import { createPublicClient, http } from "viem";
import current from "../deployments/robinhood-current.json";
import { type CustodyReport, custodyManifest, verifyCustody } from "./custody";

const manifest = custodyManifest.parse(current);
const FRESH_MS = 30_000;
const RETRY_MS = 5_000;
const MAX_BLOCK_AGE_MS = 120_000;

interface StatusBase {
  checkedAt: string;
  expiresAt: string;
  explorerUrl: string;
  manifest: typeof manifest;
}

export type CustodyStatus = StatusBase &
  ({ ok: true; report: CustodyReport } | { ok: false; report: null; reason: "unavailable" | "stale_block" });

/** Failures replace expired results; a previous successful check never stands in for a failed read. */
export function createCustodyStatus(read: () => Promise<CustodyReport>, now: () => number = Date.now) {
  let cached: CustodyStatus | null = null;
  let pending: Promise<CustodyStatus> | null = null;
  return async (): Promise<CustodyStatus> => {
    if (cached && now() < Date.parse(cached.expiresAt)) return cached;
    if (pending) return pending;
    pending = (async () => {
      let report: CustodyReport | null = null;
      let reason: "unavailable" | "stale_block" = "unavailable";
      try {
        const answer = await read();
        const timestamps = [answer.block.timestamp];
        if (answer.settlement?.model === "uma_ccip")
          timestamps.push(answer.settlement.source.block.timestamp);
        const stale = timestamps.some((timestamp) => {
          const age = now() - Number(timestamp) * 1000;
          return !Number.isFinite(age) || age < -30_000 || age > MAX_BLOCK_AGE_MS;
        });
        if (stale) reason = "stale_block";
        else report = answer;
      } catch {
        // RPC error messages can include credentials. Only the availability state is public.
        reason = "unavailable";
      }
      const checkedAt = now();
      const base = {
        checkedAt: new Date(checkedAt).toISOString(),
        expiresAt: new Date(checkedAt + (report ? FRESH_MS : RETRY_MS)).toISOString(),
        explorerUrl: ROBINHOOD_CHAIN.explorerUrl,
        manifest,
      };
      cached = report ? { ...base, ok: true, report } : { ...base, ok: false, report: null, reason };
      return cached;
    })();
    try {
      return await pending;
    } finally {
      pending = null;
    }
  };
}

export const payoutCustodyStatus = createCustodyStatus(() => {
  const client = createPublicClient({
    transport: http(ROBINHOOD_CHAIN.rpcUrl, {
      timeout: 4_000,
      retryCount: 0,
      fetchOptions: { signal: AbortSignal.timeout(10_000) },
    }),
  });
  const base =
    manifest.lock?.vault.verifier.model === "uma_ccip"
      ? createPublicClient({
          transport: http("https://mainnet.base.org", {
            timeout: 4_000,
            retryCount: 0,
            fetchOptions: { signal: AbortSignal.timeout(10_000) },
          }),
        })
      : undefined;
  return verifyCustody(client, manifest, base);
});
