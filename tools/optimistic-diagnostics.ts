import type { PublicClient } from "viem";

export type CoverageStage =
  | "chain_checkpoint"
  | "saved_checkpoint"
  | "deployment_boundary"
  | "relay_config"
  | "relay_runtime"
  | "proposal_range"
  | "proposal_event"
  | "cursor_checkpoint"
  | "assertion_state"
  | "snapshot_recheck";

const methods = {
  getChainId: "eth_chainId",
  getBlock: "eth_getBlockByNumber",
  getCode: "eth_getCode",
  getLogs: "eth_getLogs",
  readContract: "eth_call",
} as const;
const errorClasses = new Set([
  "HttpRequestError",
  "RpcRequestError",
  "TimeoutError",
  "AbortError",
  "InvalidParamsRpcError",
  "InternalRpcError",
  "UnknownRpcError",
  "LimitExceededRpcError",
  "ResourceUnavailableRpcError",
  "ResourceNotFoundRpcError",
  "InvalidInputRpcError",
  "ParseRpcError",
  "InvalidRequestRpcError",
  "MethodNotFoundRpcError",
  "MethodNotSupportedRpcError",
  "ContractFunctionExecutionError",
  "CallExecutionError",
]);

export interface CoverageTrace {
  stage: CoverageStage;
  observedFinalized: string | null;
  rpc?: {
    method: string;
    block?: string;
    fromBlock?: string;
    toBlock?: string;
    elapsedMs: number;
    errorClass: string;
    rpcCode?: number;
    httpStatus?: number;
    category: "rate_limited" | "forbidden" | "unsupported_block" | "timeout" | "other";
  };
}

export interface CoverageDiagnostic extends CoverageTrace {
  chain: "base";
  reason: "rpc_error" | "finalized_regressed" | "checkpoint_hash_changed" | "validation_failed";
  savedCursor: string | null;
}

function safeError(error: unknown) {
  let errorClass = "unknown";
  let rpcCode: number | undefined;
  let httpStatus: number | undefined;
  const categories = new Set<string>();
  try {
    for (let depth = 0, cause = error; depth < 8 && cause && typeof cause === "object"; depth++) {
      const value = cause as Record<string, unknown>;
      if (errorClass === "unknown" && typeof value.name === "string" && errorClasses.has(value.name))
        errorClass = value.name;
      if (typeof value.code === "number" && Number.isInteger(value.code) && Math.abs(value.code) < 2 ** 31)
        rpcCode ??= value.code;
      if (
        typeof value.status === "number" &&
        Number.isInteger(value.status) &&
        value.status >= 100 &&
        value.status <= 599
      )
        httpStatus ??= value.status;
      if (value.name === "TimeoutError" || value.name === "AbortError") categories.add("timeout");
      for (const text of [value.message, value.details]) {
        if (typeof text !== "string") continue;
        if (/unsupported block|header not found|missing trie node/i.test(text))
          categories.add("unsupported_block");
        if (/rate.?limit|request limit|too many requests|limit exceeded/i.test(text))
          categories.add("rate_limited");
        if (/forbidden|access denied/i.test(text)) categories.add("forbidden");
        if (/time[do]?\s*out|timeout|aborted/i.test(text)) categories.add("timeout");
      }
      cause = value.cause;
    }
  } catch {
    return { errorClass: "unknown", category: "other" } as const;
  }
  if (httpStatus === 429) categories.add("rate_limited");
  if (httpStatus === 403) categories.add("forbidden");
  const category =
    (["rate_limited", "forbidden", "unsupported_block", "timeout"] as const).find((item) =>
      categories.has(item),
    ) ?? "other";
  return { errorClass, rpcCode, httpStatus, category } as const;
}

const height = (value: unknown) =>
  typeof value === "bigint" && value >= 0n && value < 2n ** 64n ? value.toString() : undefined;

export function traceCoverage(client: PublicClient, trace: CoverageTrace): PublicClient {
  return new Proxy(client, {
    get(target, key) {
      const method = Reflect.get(target, key);
      if (typeof key !== "string" || !Object.hasOwn(methods, key) || typeof method !== "function")
        return method;
      return async (...args: unknown[]) => {
        const started = Date.now();
        try {
          return await Reflect.apply(method, target, args);
        } catch (error) {
          const request = args[0] && typeof args[0] === "object" ? (args[0] as Record<string, unknown>) : {};
          trace.rpc ??= {
            method: methods[key as keyof typeof methods],
            block: height(request.blockNumber),
            fromBlock: height(request.fromBlock),
            toBlock: height(request.toBlock),
            elapsedMs: Date.now() - started,
            ...safeError(error),
          };
          throw error;
        }
      };
    },
  });
}
