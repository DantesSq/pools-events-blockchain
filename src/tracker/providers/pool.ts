import { AsyncLocalStorage } from "node:async_hooks";
import type { ChainConfig, RpcCapabilities, RpcEndpoint, RpcRole } from "@/chains/types";
import { createEndpointClient, toRpcError, type EndpointClient, type RequestInstrument } from "./endpoint-client";
import { CALLER_HANDLED_KINDS, RpcError, type RpcErrorKind } from "./errors";
import { createRateLimiter, type RateLimiter } from "./rate-limiter";

/**
 * Hands out viem clients: `pool.use({ role }, (client) => client.getLogs(…))`.
 *
 * It adds only what viem lacks — endpoint choice by role and MEASURED capability, in the chain
 * config's preference order; per-endpoint rate limiting; failover; cooldowns. viem's `fallback()`
 * transport is not used because it hides WHICH endpoint answered, and adaptive log ranges,
 * capabilities and cooldowns are all per endpoint.
 *
 * `RpcError.kind` decides what fails over. Range and result-limit errors return to the caller
 * for adaptation. `execution`, `stuck-stream` and `invalid-request` also return directly;
 * `head-moved` aborts the current update for a later poll. A journal mismatch tries another
 * endpoint, then requires a fresh head poll even if that endpoint's answer passes validation.
 *
 * Cooldowns punish unreliability only. `no-archive` and `unsupported` are capability mismatches:
 * the endpoint is skipped for that request and its health is untouched. A journal mismatch
 * may be a normal reorg between reads, so it also leaves endpoint health untouched.
 */

export interface EndpointSelector {
  role: RpcRole;
  needsArchive?: boolean;
  exclude?: readonly string[];
  /** for callers that adapt to `measured` values, e.g. only endpoints serving logs by block hash */
  accepts?: (measured: RpcCapabilities) => boolean;
}

export interface EndpointInfo {
  url: string;
  measured: RpcCapabilities;
  eligibleEndpointCount: number;
  /**
   * Prepays rate slots so actions can be issued in one tick. Measured batch support lets viem
   * group up to two requests; otherwise they travel separately. Even a shared batch does not
   * prove the provider used the same backend or chain view for both answers.
   */
  together<T>(requestCount: number, issue: () => Promise<T>): Promise<T>;
}

export interface EndpointStats {
  url: string;
  requests: number;
  requestsByMethod: Record<string, number>;
  errorsByKind: Partial<Record<RpcErrorKind, number>>;
  coolingDownUntil: number | null;
}

export interface RpcPool {
  /** Every failure surfaces as an `RpcError`; viem's original error is its `cause`. */
  use<T>(selector: EndpointSelector, work: (client: EndpointClient, endpoint: EndpointInfo) => Promise<T>): Promise<T>;
  stats(): EndpointStats[];
}

export interface RpcPoolOptions {
  config: ChainConfig;
  createClient?: (url: string, instrument: RequestInstrument, measured: RpcCapabilities) => EndpointClient;
  defaultMaxRequestsPerSecond?: number;
  failuresBeforeCooldown?: number;
  cooldownBaseMs?: number;
  cooldownMaxMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  log?: Pick<Console, "warn">;
}

/** Slots already paid for by `together`, visible only to the call chain that paid for them. */
const prepaidSlots = new AsyncLocalStorage<{ remaining: number }>();

const UNHEALTHY_KINDS: readonly RpcErrorKind[] = ["transient", "timeout", "behind-head", "rate-limited", "invalid-response"];

interface EndpointState {
  rpc: RpcEndpoint;
  client: EndpointClient;
  limiter: RateLimiter;
  consecutiveFailures: number;
  consecutiveCooldowns: number;
  coolingDownUntil: number;
  requests: number;
  requestsByMethod: Record<string, number>;
  errorsByKind: Partial<Record<RpcErrorKind, number>>;
}

export function createRpcPool(options: RpcPoolOptions): RpcPool {
  const {
    config,
    createClient = (url, instrument, measured) => createEndpointClient(url, { instrument, supportsBatch: measured.supportsBatch === true }),
    defaultMaxRequestsPerSecond = 5,
    failuresBeforeCooldown = 3,
    cooldownBaseMs = 5_000,
    cooldownMaxMs = 300_000,
    now = Date.now,
    sleep,
    log = console,
  } = options;

  const attempts = new AsyncLocalStorage<{ transportErrors: Set<RpcError>; successfulRequests: number }>();

  function recordFailure(state: EndpointState, error: RpcError): void {
    state.errorsByKind[error.kind] = (state.errorsByKind[error.kind] ?? 0) + 1;
    if (!UNHEALTHY_KINDS.includes(error.kind)) return;

    state.consecutiveFailures += 1;
    // a 429 is the endpoint asking for a pause — grant it at once instead of after three strikes
    if (error.kind !== "rate-limited" && state.consecutiveFailures < failuresBeforeCooldown) return;

    const cooldownMs = Math.min(cooldownBaseMs * 2 ** state.consecutiveCooldowns, cooldownMaxMs);
    state.consecutiveCooldowns += 1;
    state.consecutiveFailures = 0;
    state.coolingDownUntil = now() + cooldownMs;
    log.warn(
      `[rpc] ${config.chain} ${state.rpc.url}: cooling down ${cooldownMs}ms after ${error.kind} — ${error.message.slice(0, 120)}`
    );
  }

  const states: EndpointState[] = config.rpcs.map((rpc) => {
    const state = {
      rpc,
      limiter: createRateLimiter({
        requestsPerSecond: rpc.maxRequestsPerSecond ?? defaultMaxRequestsPerSecond,
        now,
        sleep,
      }),
      consecutiveFailures: 0,
      consecutiveCooldowns: 0,
      coolingDownUntil: 0,
      requests: 0,
      requestsByMethod: {},
      errorsByKind: {},
    } as EndpointState;

    const instrument: RequestInstrument = async (method, send) => {
      const prepaid = prepaidSlots.getStore();
      if (prepaid && prepaid.remaining > 0) prepaid.remaining -= 1;
      else await state.limiter.acquire();
      state.requests += 1;
      state.requestsByMethod[method] = (state.requestsByMethod[method] ?? 0) + 1;
      const attempt = attempts.getStore();
      try {
        const result = await send();
        if (attempt) attempt.successfulRequests += 1;
        return result;
      } catch (error) {
        const rpcError = toRpcError(error, method);
        recordFailure(state, rpcError);
        attempt?.transportErrors.add(rpcError);
        throw rpcError;
      }
    };
    state.client = createClient(rpc.url, instrument, rpc.measured);
    return state;
  });

  /** Healthy endpoints in config order; cooling ones last, soonest-to-recover first — a last resort beats giving up. */
  function candidates(selector: EndpointSelector): EndpointState[] {
    const eligible = states.filter(
      ({ rpc }) =>
        rpc.roles.includes(selector.role) &&
        !selector.exclude?.includes(rpc.url) &&
        (!selector.needsArchive || rpc.measured.archive) &&
        (!selector.accepts || selector.accepts(rpc.measured))
    );
    const healthy = eligible.filter((state) => state.coolingDownUntil <= now());
    const cooling = eligible
      .filter((state) => state.coolingDownUntil > now())
      .sort((a, b) => a.coolingDownUntil - b.coolingDownUntil);
    return [...healthy, ...cooling];
  }

  async function use<T>(
    selector: EndpointSelector,
    work: (client: EndpointClient, endpoint: EndpointInfo) => Promise<T>
  ): Promise<T> {
    const tried: string[] = [];
    const visited = new Set<string>();
    let lastError: RpcError | undefined;
    let journalMismatch: RpcError | undefined;

    const eligible = candidates(selector);
    const eligibleEndpointCount = new Set(eligible.map((state) => state.rpc.url)).size;
    for (const state of eligible) {
      if (visited.has(state.rpc.url)) continue;
      visited.add(state.rpc.url);
      const attempt = { transportErrors: new Set<RpcError>(), successfulRequests: 0 };
      let result: T;
      try {
        result = await attempts.run(attempt, () => work(state.client, {
          url: state.rpc.url,
          measured: state.rpc.measured,
          eligibleEndpointCount,
          together: async (requestCount, issue) => {
            for (let i = 0; i < requestCount; i++) await state.limiter.acquire();
            return prepaidSlots.run({ remaining: requestCount }, issue);
          },
        }));
      } catch (error) {
        const rpcError = toRpcError(error);
        // viem can wrap transport errors; toRpcError recovers the same classified instance.
        if (!attempt.transportErrors.has(rpcError) && rpcError.kind !== "head-moved" && rpcError.kind !== "invalid-request") {
          recordFailure(state, rpcError);
        }
        if (CALLER_HANDLED_KINDS.includes(rpcError.kind)) throw rpcError;
        if (rpcError.kind === "journal-mismatch") journalMismatch ??= rpcError;
        lastError = rpcError;
        tried.push(`${state.rpc.url} (${rpcError.kind})`);
        continue;
      }
      // A successful batch member is insufficient: the complete callback must accept the answer.
      if (attempt.successfulRequests > 0) {
        state.consecutiveFailures = 0;
        state.consecutiveCooldowns = 0;
      }
      if (journalMismatch) throw headPollRequired(journalMismatch);
      return result;
    }

    if (journalMismatch) throw headPollRequired(journalMismatch);
    const need = `${selector.role}${selector.needsArchive ? "+archive" : ""}`;
    if (!lastError) throw new Error(`${config.chain}: no endpoint configured for ${need}`);
    throw new RpcError(`${config.chain}: every ${need} endpoint failed — ${tried.join(", ")}. Last: ${lastError.message}`, {
      method: "pool",
      code: lastError.code,
      httpStatus: lastError.httpStatus,
      knownKind: lastError.kind,
      cause: lastError,
    });
  }

  function headPollRequired(cause: RpcError): RpcError {
    return new RpcError("Log page disagreed with the journal; re-poll the head before applying logs", {
      method: "eth_getLogs",
      knownKind: "head-moved",
      cause,
    });
  }

  return {
    use,
    stats: () =>
      states.map((state) => ({
        url: state.rpc.url,
        requests: state.requests,
        requestsByMethod: { ...state.requestsByMethod },
        errorsByKind: { ...state.errorsByKind },
        coolingDownUntil: state.coolingDownUntil > now() ? state.coolingDownUntil : null,
      })),
  };
}
