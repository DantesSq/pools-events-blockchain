import { BaseError, BlockNotFoundError, HttpRequestError, RpcRequestError, TimeoutError, createPublicClient, http, type PublicClient, type Transport } from "viem";
import { RpcError } from "./errors";

export type EndpointClient = PublicClient;

/** Wraps ONE JSON-RPC request: the pool uses it to rate-limit, track health and classify errors. */
export type RequestInstrument = <T>(method: string, send: () => Promise<T>) => Promise<T>;

/**
 * A plain viem client for one RPC URL. Callers use ordinary viem actions; what the pool adds
 * sits in the TRANSPORT, so every action — `getLogs`, `multicall`, `readContract` — is
 * instrumented per real JSON-RPC request without the caller knowing.
 *
 *  - Batching is enabled only with measured support, with at most two requests per batch.
 *    Sharing a batch is a heuristic: providers may still route its members to different backends.
 *  - `retryCount: 0`  retries and failover belong to the pool; viem retrying underneath would
 *                     hide failures from it.
 *  - `cacheTime: 0`   viem caches `getBlockNumber` for seconds by default. A head tracker must
 *                     never read a cached head.
 */
export function createEndpointClient(
  url: string,
  options: { instrument?: RequestInstrument; timeoutMs?: number; supportsBatch?: boolean } = {}
): EndpointClient {
  const { instrument, timeoutMs = 20_000, supportsBatch = false } = options;
  const base = http(url, {
    batch: supportsBatch ? { wait: 0, batchSize: 2 } : false,
    retryCount: 0,
    timeout: timeoutMs,
    // Some RPCs sit behind Cloudflare and serve a 403 challenge to the runtime's default User-Agent.
    fetchOptions: { headers: { "user-agent": "dex-tracker/1.0" } },
  });

  const transport: Transport = (parameters) => {
    const inner = base(parameters);
    if (!instrument) return inner;
    const request = ((args: { method: string }) =>
      instrument(args.method, () => inner.request(args as never))) as typeof inner.request;
    return { ...inner, request };
  };

  return createPublicClient({ transport, cacheTime: 0 });
}

/**
 * viem wraps the provider's answer several layers deep (and wraps again inside `readContract`);
 * the classifier needs the original code and text.
 */
export function toRpcError(error: unknown, method = "unknown"): RpcError {
  if (error instanceof RpcError) return error;
  if (error instanceof BaseError) {
    const alreadyClassified = error.walk((cause) => cause instanceof RpcError);
    if (alreadyClassified instanceof RpcError) return alreadyClassified;

    const missingBlock = error.walk((cause) => cause instanceof BlockNotFoundError);
    if (missingBlock instanceof BlockNotFoundError) {
      return new RpcError("Requested block is unavailable", { method, knownKind: "behind-head", cause: error });
    }

    const timeout = error.walk((cause) => cause instanceof TimeoutError);
    if (timeout instanceof TimeoutError) {
      return new RpcError("RPC request timed out", { method, knownKind: "timeout", cause: error });
    }

    const rpc = error.walk((cause) => cause instanceof RpcRequestError) as RpcRequestError | null;
    // an error object without a `message` leaves `details` undefined (api.zan.top, 2026-12-16)
    if (rpc) return new RpcError(rpc.details || rpc.shortMessage, { method, code: rpc.code, cause: error });

    const httpError = error.walk((cause) => cause instanceof HttpRequestError) as HttpRequestError | null;
    if (httpError) {
      // viem stops at the status line, but providers often explain themselves in the body —
      // publicnode's 403 carries "Archive requests require a personal token".
      const body = Array.isArray(httpError.body) ? httpError.body[0] : httpError.body;
      const explained = (body as { error?: { code?: number; message?: string } } | undefined)?.error;
      return new RpcError(explained?.message ?? `HTTP ${httpError.status ?? "?"}: ${httpError.details}`, {
        method,
        code: explained?.code,
        httpStatus: httpError.status,
        cause: error,
      });
    }
    return new RpcError(error.details || error.shortMessage, { method, cause: error });
  }
  return new RpcError(error instanceof Error ? error.message : String(error), { method, cause: error });
}
