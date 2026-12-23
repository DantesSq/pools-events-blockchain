import { describe, expect, it } from "bun:test";
import { BaseError, BlockNotFoundError } from "viem";
import type { ChainConfig, RpcCapabilities, RpcEndpoint } from "@/chains/types";
import { ETHEREUM } from "@/chains/ethereum";
import type { EndpointClient, RequestInstrument } from "../endpoint-client";
import { RpcError } from "../errors";
import { createRpcPool } from "../pool";
import { createRateLimiter } from "../rate-limiter";

const measured = (overrides: Partial<RpcCapabilities> = {}): RpcCapabilities =>
  ({ ...ETHEREUM.rpcs.find(({ roles }) => roles.includes("logs"))!.measured, ...overrides });
const rpc = (
  url: string,
  roles: RpcEndpoint["roles"],
  options: { measured?: Partial<RpcCapabilities>; maxRequestsPerSecond?: number } = {}
): RpcEndpoint => ({ url, roles, maxRequestsPerSecond: options.maxRequestsPerSecond, measured: measured(options.measured) });

type Answer = unknown | Error;

/** An answer that never comes, as from mevblocker's timeouts on 2026-12-03 */
const HANG = Symbol("hang");

/**
 * Fake viem clients, one per URL. Each action sends ONE request through the pool's instrument —
 * exactly where the real transport calls it — and answers from a script (the last answer repeats).
 */
function harness(
  rpcs: RpcEndpoint[],
  scripts: Record<string, Answer[]>,
  options: { requestTimeoutMs?: number; retryWaitMaxMs?: number; maxReadsInFlight?: number; pause?: Promise<unknown> } = {}
) {
  const calls: { url: string; method: string }[] = [];
  const sleeps: number[] = [];
  const warnings: string[] = [];
  const inFlight = { now: 0, most: 0 };
  let clock = 0;

  const createClient = (url: string, instrument: RequestInstrument) => {
    const action = (method: string) => () =>
      instrument(method, async () => {
        calls.push({ url, method });
        const script = scripts[url] ?? [];
        const answer = script.length > 1 ? script.shift() : script[0];
        if (answer instanceof Error) throw answer;
        if (answer === HANG) return new Promise(() => {});
        inFlight.now += 1;
        inFlight.most = Math.max(inFlight.most, inFlight.now);
        // a promise in the script is an answer still on its way
        try { return await answer; } finally { inFlight.now -= 1; }
      });
    return {
      getBlockNumber: action("eth_blockNumber"),
      getLogs: action("eth_getLogs"),
      getCode: action("eth_getCode"),
      readContract: action("eth_call"),
    } as unknown as EndpointClient;
  };

  const pool = createRpcPool({
    config: { ...ETHEREUM, rpcs, maxReadsInFlight: options.maxReadsInFlight } as ChainConfig,
    createClient,
    defaultMaxRequestsPerSecond: Infinity,
    failuresBeforeCooldown: 3,
    cooldownBaseMs: 5_000,
    cooldownMaxMs: 20_000,
    requestTimeoutMs: options.requestTimeoutMs,
    // off unless a test is about it: a second round would change every other test's counts
    retryWaitMaxMs: options.retryWaitMaxMs ?? 0,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
      if (options.pause) await options.pause;
    },
    log: { warn: (line: string) => warnings.push(line) },
  });

  const head = () => pool.use({ role: "head" }, (client) => client.getBlockNumber());
  const logs = () => pool.use({ role: "logs" }, (client) => client.getLogs());
  const state = () => pool.use({ role: "state" }, (client) => client.readContract({} as never));
  return { pool, head, logs, state, calls, sleeps, warnings, inFlight, advance: (ms: number) => (clock += ms), urls: () => calls.map((c) => c.url) };
}

/** An answer on its way for a few real milliseconds, so that reads asked together can be seen to overlap. */
const slowly = (answer: unknown) => Bun.sleep(3).then(() => answer);

const down = (message = "fetch failed") => new RpcError(message, { method: "eth_blockNumber" });
const rateLimited = () => new RpcError("HTTP 429: Too Many Requests", { method: "eth_blockNumber", httpStatus: 429 });

describe("createRateLimiter", () => {
  function limiter(requestsPerSecond: number) {
    let clock = 0;
    const sleeps: number[] = [];
    const rate = createRateLimiter({ requestsPerSecond, now: () => clock, sleep: async (ms) => (sleeps.push(ms), (clock += ms)) });
    return { rate, sleeps, advance: (ms: number) => (clock += ms) };
  }

  it("lets the first request through and spaces the rest evenly", async () => {
    const t = limiter(4);
    for (let i = 0; i < 3; i++) await t.rate.acquire();
    expect(t.sleeps).toEqual([250, 250]);
  });

  it("does not make an idle caller pay for time already passed", async () => {
    const t = limiter(4);
    await t.rate.acquire();
    t.advance(10_000);
    await t.rate.acquire();
    expect(t.sleeps).toEqual([]);
  });

  it("books slots synchronously, so concurrent callers queue instead of bursting", async () => {
    // a clock that stands still: all three callers arrive at t=0 and must get slots 0, 100, 200
    const waits: number[] = [];
    const rate = createRateLimiter({ requestsPerSecond: 10, now: () => 0, sleep: async (ms) => void waits.push(ms) });
    await Promise.all([rate.acquire(), rate.acquire(), rate.acquire()]);
    expect(waits).toEqual([100, 200]);
  });

  it("rejects a nonsensical rate", () => {
    expect(() => createRateLimiter({ requestsPerSecond: 0 })).toThrow();
  });
});

describe("endpoint choice", () => {
  it("excludes the observing endpoint and counts only eligible alternatives", async () => {
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"]), rpc("c", ["state"])], { a: [1n], b: [2n] });
    const result = await t.pool.use({ role: "head", exclude: ["a"] }, async (client, endpoint) => ({
      head: await client.getBlockNumber(), count: endpoint.eligibleEndpointCount,
    }));
    expect(result).toEqual({ head: 2n, count: 1 });
    expect(t.urls()).toEqual(["b"]);
  });

  it("never falls back to an excluded endpoint when the alternative fails", async () => {
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [1n], b: [down()] });
    await expect(t.pool.use({ role: "head", exclude: ["a"] }, (client) => client.getBlockNumber())).rejects.toThrow();
    expect(t.urls()).toEqual(["b"]);
  });

  it("asks the endpoint named `last` after the other healthy ones, but before a cooling one", async () => {
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [1n], b: [down(), down(), down(), 2n] });
    const doubtingA = () => t.pool.use({ role: "head", last: "a" }, (client) => client.getBlockNumber());
    for (let call = 0; call < 3; call++) expect(await doubtingA()).toBe(1n);
    expect(t.urls()).toEqual(["b", "a", "b", "a", "b", "a"]);
    expect(await doubtingA()).toBe(1n);
    expect(t.urls().slice(6)).toEqual(["a"]);
  });

  it("uses the config's preference order, filtered by role", async () => {
    const t = harness([rpc("a", ["state"]), rpc("b", ["head", "logs"]), rpc("c", ["head"])], { b: [16n], c: [17n] });
    expect(await t.head()).toBe(16n);
    expect(t.urls()).toEqual(["b"]);
  });

  it("sends historical reads only to endpoints measured as archive", async () => {
    const t = harness([rpc("pruned", ["state"], { measured: { archive: false } }), rpc("archive", ["state"])], { archive: ["0x60"] });
    await t.pool.use({ role: "state", needsArchive: true }, (client) => client.getCode({ address: "0x00" as never }));
    expect(t.urls()).toEqual(["archive"]);
  });

  it("lets the caller filter on any measured capability", async () => {
    const t = harness(
      [rpc("no-hash", ["logs"], { measured: { supportsLogsByBlockHash: false } }), rpc("by-hash", ["logs"])],
      { "by-hash": [[]] }
    );
    await t.pool.use({ role: "logs", accepts: (m) => m.supportsLogsByBlockHash }, (client) => client.getLogs());
    expect(t.urls()).toEqual(["by-hash"]);
  });

  it("tells the work which endpoint it got — adaptive ranges are per endpoint", async () => {
    const t = harness([rpc("a", ["logs"], { measured: { maxLogsRangeByAddress: 10 } })], { a: [[]] });
    const seen = await t.pool.use({ role: "logs" }, async (_client, endpoint) => endpoint);
    expect(seen).toMatchObject({ url: "a", measured: { maxLogsRangeByAddress: 10 } });
  });

  it("fails clearly when no endpoint has the role", async () => {
    const t = harness([rpc("a", ["state"])], {});
    await expect(t.logs()).rejects.toThrow("no endpoint configured for logs");
  });
});

describe("failover", () => {
  it("aborts head-moved without failing over or cooling down the endpoint", async () => {
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [1n], b: [2n] });
    const moved = new RpcError("observed block changed", { method: "eth_getBlockByNumber", knownKind: "head-moved" });
    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(t.pool.use({ role: "head" }, async (client) => {
        await client.getBlockNumber();
        throw moved;
      })).rejects.toThrow(moved);
    }
    expect(t.urls()).toEqual(Array(5).fill("a"));
    expect(t.pool.stats()[0]!.coolingDownUntil).toBeNull();
    expect(t.warnings).toEqual([]);
  });

  it("returns a terminal stuck-stream error without trying another endpoint", async () => {
    const error = new RpcError("single block exceeds result limit", { method: "eth_getLogs", knownKind: "stuck-stream" });
    const t = harness([rpc("a", ["logs"]), rpc("b", ["logs"])], { a: [[]], b: [[]] });
    const visited: string[] = [];
    await expect(t.pool.use({ role: "logs" }, async (client, endpoint) => {
      visited.push(endpoint.url);
      await client.getLogs();
      throw error;
    })).rejects.toThrow(error);
    expect(visited).toEqual(["a"]);
    expect(t.pool.stats()[0]!.coolingDownUntil).toBeNull();
  });

  it("moves to the next endpoint on a transient failure", async () => {
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [down()], b: [16n] });
    expect(await t.head()).toBe(16n);
    expect(t.urls()).toEqual(["a", "b"]);
  });

  it("hands range, result-size and revert errors STRAIGHT BACK — another endpoint cannot fix them", async () => {
    const messages = [
      "query returned more than 10000 results. Try with this block range [0x1, 0x2].",
      "eth_getLogs is limited to 0 - 50 blocks range",
      "execution reverted: K",
    ];
    for (const message of messages) {
      const t = harness([rpc("a", ["logs"]), rpc("b", ["logs"])], { a: [new Error(message)], b: [[]] });
      const error = (await t.logs().catch((e) => e)) as RpcError;
      expect(error).toBeInstanceOf(RpcError);
      expect(error.message).toBe(message);
      expect(t.urls()).toEqual(["a"]);
    }
  });

  it("keeps the provider's numbers on a range error, for the caller to adapt with", async () => {
    const t = harness([rpc("a", ["logs"])], { a: [new Error("eth_getLogs is limited to 0 - 50 blocks range")] });
    const error = (await t.logs().catch((e) => e)) as RpcError;
    expect([error.kind, error.providerStatedMaxRange]).toEqual(["range-too-wide", 50]);
  });

  it("skips an endpoint that lacks the capability WITHOUT hurting its health", async () => {
    const refused = new RpcError("Please specify an address in your request", { method: "eth_getLogs", code: -32701 });
    const t = harness([rpc("a", ["logs"]), rpc("b", ["logs"])], { a: [refused], b: [[]] });
    for (let i = 0; i < 5; i++) await t.logs();

    expect(t.pool.stats()[0]).toMatchObject({ errorsByKind: { unsupported: 5 }, coolingDownUntil: null });
    expect(t.warnings).toEqual([]);
  });

  it("reports every endpoint it tried, and keeps the last failure's kind", async () => {
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [down()], b: [rateLimited()] });
    const error = (await t.head().catch((e) => e)) as RpcError;
    expect(error.message).toContain("a (transient), b (rate-limited)");
    expect(error.kind).toBe("rate-limited");
  });

  it("an action making several requests is tracked per request", async () => {
    const t = harness([rpc("a", ["state"])], { a: ["0x1"] });
    await t.pool.use({ role: "state" }, async (client) => {
      await client.readContract({} as never);
      await client.readContract({} as never);
    });
    expect(t.pool.stats()[0]!.requests).toBe(2);
  });

  it("counts requests per method, failed ones included", async () => {
    const t = harness([rpc("a", ["head", "logs"]), rpc("b", ["head", "logs"])], { a: [down(), "0x1"], b: ["0x2"] });
    await t.head(); await t.head(); await t.logs();
    expect(t.pool.stats().map(({ requests, requestsByMethod }) => ({ requests, requestsByMethod }))).toEqual([
      { requests: 3, requestsByMethod: { eth_blockNumber: 2, eth_getLogs: 1 } },
      { requests: 1, requestsByMethod: { eth_blockNumber: 1 } },
    ]);
  });
});

describe("cooldowns", () => {
  it("counts timeouts as unhealthy failures and fails over", async () => {
    const error = new RpcError("request timed out", { method: "eth_blockNumber" });
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [error], b: [16n] });
    for (let i = 0; i < 3; i++) expect(await t.head()).toBe(16n);
    expect(t.pool.stats()[0]).toMatchObject({ errorsByKind: { timeout: 3 }, coolingDownUntil: 5_000 });
  });

  it("benches an endpoint after three consecutive failures, then prefers the healthy one", async () => {
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [down()], b: [16n] });
    for (let i = 0; i < 3; i++) await t.head();
    expect(t.warnings).toHaveLength(1);

    const before = t.calls.length;
    await t.head();
    expect(t.urls().slice(before)).toEqual(["b"]);
    expect(t.pool.stats()[0]!.coolingDownUntil).toBe(5_000);
  });

  it("a success resets the strike count", async () => {
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [down(), down(), 1n, down(), down(), 2n], b: [16n] });
    for (let i = 0; i < 6; i++) await t.head();
    expect(t.warnings).toEqual([]);
  });

  it("a 429 benches the endpoint at once", async () => {
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [rateLimited()], b: [16n] });
    await t.head();
    expect(t.pool.stats()[0]!.coolingDownUntil).toBe(5_000);
  });

  it("returns after the cooldown, and doubles it when the endpoint fails again — up to the cap", async () => {
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [rateLimited()], b: [16n] });
    for (let i = 0; i < 4; i++) {
      await t.head();
      t.advance(60_000);
    }
    const durations = t.warnings.map((line) => Number(/cooling down (\d+)ms/.exec(line)![1]));
    expect(durations).toEqual([5_000, 10_000, 20_000, 20_000]);
  });

  it("still tries a benched endpoint as a LAST RESORT when nothing healthy is left", async () => {
    const t = harness([rpc("a", ["head"])], { a: [down(), down(), down(), 16n] });
    for (let i = 0; i < 3; i++) await t.head().catch(() => {});
    expect(await t.head()).toBe(16n);
  });
});

describe("a request that does not answer", () => {
  it("is cut at the timeout and read from the next endpoint", async () => {
    const t = harness([rpc("a", ["state"]), rpc("b", ["state"])], { a: [HANG], b: [7n] }, { requestTimeoutMs: 20 });
    expect(await t.state()).toBe(7n);
    expect(t.urls()).toEqual(["a", "b"]);
    expect(t.pool.stats()[0]!.errorsByKind).toEqual({ timeout: 1 });
  });

  it("is cut the same way for head and log requests", async () => {
    const t = harness([rpc("a", ["head", "logs"]), rpc("b", ["head", "logs"])], { a: [HANG], b: [3n] }, { requestTimeoutMs: 20 });
    expect(await t.head()).toBe(3n);
    expect(await t.logs() as unknown).toBe(3n);
    expect(t.urls()).toEqual(["a", "b", "a", "b"]);
    expect(t.pool.stats()[0]!.errorsByKind).toEqual({ timeout: 2 });
  });
});

describe("state reads", () => {
  it("go first to the endpoint with the fewest failures in the last 10 minutes, though none was cooled down", async () => {
    const t = harness([rpc("a", ["state"]), rpc("b", ["state"])], { a: [down(), 1n], b: [2n] });
    expect(await t.state()).toBe(2n);
    expect(await t.state()).toBe(2n);
    expect(t.urls()).toEqual(["a", "b", "b"]);
    expect(t.pool.stats()[0]!.coolingDownUntil).toBeNull();

    t.advance(10 * 60_000);
    expect(await t.state()).toBe(1n);
    expect(t.urls().at(-1)).toBe("a");
  });

  it("do not reorder log requests, whose page size depends on the endpoint", async () => {
    const t = harness([rpc("a", ["state", "logs"]), rpc("b", ["state", "logs"])], { a: [down(), 5n], b: [2n] });
    await t.state();
    expect(await t.logs() as unknown).toBe(5n);
    expect(t.urls()).toEqual(["a", "b", "a"]);
  });

  it("count only unhealthy failures against an endpoint", async () => {
    const revert = new RpcError("execution reverted", { method: "eth_call", code: 3 });
    const t = harness([rpc("a", ["state"]), rpc("b", ["state"])], { a: [revert, 1n], b: [2n] });
    await t.state().catch(() => {});
    expect(await t.state()).toBe(2n);
    // still in the turns: one counted failure would have put it behind b
    expect(await t.state()).toBe(1n);
    expect(t.urls()).toEqual(["a", "b", "a"]);
  });

  it("take turns among the endpoints with no recent failure", async () => {
    const t = harness([rpc("a", ["state"]), rpc("b", ["state"]), rpc("c", ["state"])], { a: [1n], b: [2n], c: [3n] });
    for (let i = 0; i < 4; i++) await t.state();
    expect(t.urls()).toEqual(["a", "b", "c", "a"]);
  });

  it("go fewest recent failures first when every endpoint has some", async () => {
    const t = harness([rpc("a", ["state"]), rpc("b", ["state"])], { a: [down(), down(), 1n], b: [down(), 2n] });
    await t.state().catch(() => {});
    expect(await t.state()).toBe(2n);
    expect(await t.state()).toBe(2n);
    expect(t.urls()).toEqual(["a", "b", "a", "b", "b"]);
    expect(t.pool.stats().map(({ coolingDownUntil }) => coolingDownUntil)).toEqual([null, null]);
  });
});

describe("after every endpoint failed", () => {
  it("wait for the first cooldown to end, then try every endpoint once more", async () => {
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [rateLimited(), 1n], b: [rateLimited(), 2n] }, { retryWaitMaxMs: 30_000 });
    expect(await t.head()).toBe(1n);
    expect(t.sleeps).toEqual([5_000]);
    expect(t.urls()).toEqual(["a", "b", "a"]);
    expect(t.warnings.at(-1)).toContain("every head endpoint failed; trying them again in 5000ms");
  });

  it("wait the base cooldown when none is cooling down", async () => {
    const t = harness([rpc("a", ["head"])], { a: [down(), 1n] }, { retryWaitMaxMs: 30_000 });
    expect(await t.head()).toBe(1n);
    expect(t.sleeps).toEqual([5_000]);
  });

  it("wait no longer than the cap, then try even an endpoint still cooling down", async () => {
    const t = harness([rpc("a", ["head"])], { a: [rateLimited(), 1n] }, { retryWaitMaxMs: 3_000 });
    expect(await t.head()).toBe(1n);
    expect(t.sleeps).toEqual([3_000]);
  });

  it("try again only once, and report both rounds", async () => {
    const t = harness([rpc("a", ["head"])], { a: [down()] }, { retryWaitMaxMs: 30_000 });
    const error = (await t.head().catch((e) => e)) as RpcError;
    expect(error.message).toContain("a (transient), a (transient)");
    expect(t.sleeps).toEqual([5_000]);
  });

  it("do not wait when every endpoint lacks the block: a later head poll settles that, not time", async () => {
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [new BlockNotFoundError({ blockNumber: 1n })] , b: [new BlockNotFoundError({ blockNumber: 1n })] }, { retryWaitMaxMs: 30_000 });
    expect((await t.head().catch((e) => e) as RpcError).kind).toBe("behind-head");
    expect(t.sleeps).toEqual([]);
    expect(t.urls()).toEqual(["a", "b"]);
  });

  it("do not try again when no failure was the endpoint's health", async () => {
    const unsupported = new RpcError("method not supported", { method: "eth_blockNumber", knownKind: "unsupported" });
    const t = harness([rpc("a", ["head"])], { a: [unsupported, 1n] }, { retryWaitMaxMs: 30_000 });
    expect((await t.head().catch((e) => e) as RpcError).kind).toBe("unsupported");
    expect(t.sleeps).toEqual([]);
    expect(t.urls()).toEqual(["a"]);
  });
});

describe("together", () => {
  it("pays the rate budget up front, then issues every request with no wait in between", async () => {
    const t = harness([rpc("a", ["logs"], { maxRequestsPerSecond: 2 })], { a: [16n] });
    const timeline: string[] = [];

    await t.pool.use({ role: "logs" }, async (client, endpoint) => {
      await endpoint.together(2, () => {
        timeline.push(`sleeps before issuing: ${t.sleeps.length}`);
        return Promise.all([client.getLogs(), client.getBlockNumber()]);
      });
      timeline.push(`sleeps after: ${t.sleeps.length}`);
    });

    expect(timeline).toEqual(["sleeps before issuing: 1", "sleeps after: 1"]);
    expect(t.pool.stats()[0]!.requests).toBe(2);
  });

  it("prepaid slots are not inherited by later requests", async () => {
    const t = harness([rpc("a", ["logs"], { maxRequestsPerSecond: 2 })], { a: [16n] });
    await t.pool.use({ role: "logs" }, async (client, endpoint) => {
      await endpoint.together(3, () => client.getBlockNumber()); // one of three slots used
      await client.getBlockNumber();
    });
    expect(t.sleeps).toEqual([500, 500, 500]); // 2 for the prepaid slots, 1 for the request after
  });
});

describe("rate limiting", () => {
  it("spaces requests per endpoint at its configured rate", async () => {
    const t = harness([rpc("a", ["head"], { maxRequestsPerSecond: 2 })], { a: [16n] });
    for (let i = 0; i < 3; i++) await t.head();
    expect(t.sleeps).toEqual([500, 500]);
  });
});

describe("callback failure accounting", () => {
  it("counts viem errors thrown above a successful transport response", async () => {
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [null], b: [16n] });
    expect(await t.pool.use({ role: "head" }, async (client) => {
      const result = await client.getBlockNumber();
      if (result === null) throw new BlockNotFoundError({ blockNumber: 1n });
      return result;
    })).toBe(16n);
    expect(t.pool.stats().map((endpoint) => endpoint.errorsByKind)).toEqual([{ "behind-head": 1 }, {}]);
  });

  it("does not double-count a transport failure wrapped by viem", async () => {
    const failure = down();
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [failure], b: [16n] });
    expect(await t.pool.use({ role: "head" }, async (client) => {
      try { return await client.getBlockNumber(); }
      catch (cause) { throw new BaseError("viem wrapper", { cause: cause as Error }); }
    })).toBe(16n);
    expect(t.pool.stats()[0]!.errorsByKind.transient).toBe(1);
  });

  it("keeps accounting isolated across concurrent attempts sharing one error instance", async () => {
    const failure = down();
    const t = harness([rpc("a", ["head"]), rpc("b", ["head"])], { a: [failure], b: [16n] });
    expect(await Promise.all([t.head(), t.head(), t.head()])).toEqual([16n, 16n, 16n]);
    expect(t.pool.stats()[0]).toMatchObject({ requests: 3, errorsByKind: { transient: 3 }, coolingDownUntil: 5_000 });
    expect(t.warnings).toHaveLength(1);
  });

  it("counts two failed transport requests, but not their propagated callback error", async () => {
    const failure = down();
    const t = harness([rpc("a", ["head"])], { a: [failure] });
    await expect(t.pool.use({ role: "head" }, async (client, endpoint) => {
      const results = await endpoint.together(2, () => Promise.allSettled([client.getBlockNumber(), client.getBlockNumber()]));
      const rejected = results.find((result) => result.status === "rejected");
      if (rejected?.status === "rejected") throw rejected.reason;
    })).rejects.toMatchObject({ kind: "transient" });
    expect(t.pool.stats()[0]).toMatchObject({ requests: 2, errorsByKind: { transient: 2 }, coolingDownUntil: null });
  });

  it("does not reset health when a callback succeeds without making a request", async () => {
    const t = harness([rpc("a", ["head"])], { a: [down()] });
    await t.head().catch(() => {});
    await t.head().catch(() => {});
    await t.pool.use({ role: "head" }, async () => undefined);
    await t.head().catch(() => {});
    expect(t.pool.stats()[0]).toMatchObject({ errorsByKind: { transient: 3 }, coolingDownUntil: 5_000 });
  });

  it("resets validation strikes after the complete callback succeeds", async () => {
    const t = harness([rpc("a", ["head"])], { a: [16n] });
    const failure = new RpcError("invalid answer", { method: "eth_getBlockByNumber", knownKind: "invalid-response" });
    for (const invalid of [true, true, false, true, true]) {
      await t.pool.use({ role: "head" }, async (client) => {
        await client.getBlockNumber();
        if (invalid) throw failure;
      }).catch(() => {});
    }
    expect(t.pool.stats()[0]).toMatchObject({ errorsByKind: { "invalid-response": 4 }, coolingDownUntil: null });
    expect(t.warnings).toEqual([]);
  });

  it("never revisits a duplicated endpoint URL during failover", async () => {
    const mismatch = new RpcError("journal disagreement", { method: "eth_getLogs", knownKind: "journal-mismatch" });
    const t = harness([rpc("a", ["logs"]), rpc("a", ["logs"]), rpc("b", ["logs"])], { a: [[]], b: [[]] });
    await expect(t.pool.use({ role: "logs" }, async (client, endpoint) => {
      const logs = await client.getLogs();
      if (endpoint.url === "a") throw mismatch;
      return logs;
    })).rejects.toMatchObject({ kind: "head-moved", cause: mismatch });
    expect(t.urls()).toEqual(["a", "b"]);
  });
});

describe("reads in flight", () => {
  const three = (roles: RpcEndpoint["roles"]) => [rpc("a", roles), rpc("b", roles), rpc("c", roles)];
  const slow = () => ({ a: [slowly(16n)], b: [slowly(16n)], c: [slowly(16n)] });

  it("sends one state read at a time, though four are asked together", async () => {
    const t = harness(three(["state"]), slow());
    await Promise.all([t.state(), t.state(), t.state(), t.state()]);
    expect(t.inFlight.most).toBe(1);
    expect(t.calls).toHaveLength(4);
  });

  it("sends as many together as the chain allows", async () => {
    const t = harness(three(["state"]), slow(), { maxReadsInFlight: 2 });
    await Promise.all([t.state(), t.state(), t.state(), t.state()]);
    expect(t.inFlight.most).toBe(2);
  });

  it("counts state reads and range-log reads apart, and holds no head read", async () => {
    const t = harness(three(["state", "logs", "head"]), slow());
    await Promise.all([t.state(), t.state(), t.logs(), t.logs(), t.head(), t.head()]);
    expect(t.inFlight.most).toBe(4); // one state read, one log read, both head reads
  });

  it("refuses a limit that is not a whole number of reads", () => {
    for (const maxReadsInFlight of [0, 1.5, -1]) {
      expect(() => harness(three(["state"]), slow(), { maxReadsInFlight })).toThrow("maxReadsInFlight");
    }
  });

  it("gives its place up however a read ends", async () => {
    const mismatch = new RpcError("journal disagreement", { method: "eth_getLogs", knownKind: "journal-mismatch" });
    const refused = new RpcError("bad filter", { method: "eth_getLogs", knownKind: "invalid-request" });
    const t = harness([rpc("a", ["logs"])], { a: [[]] });
    const failing = (error: RpcError) => t.pool.use({ role: "logs" }, async () => { throw error; });

    await t.logs();
    await expect(failing(refused)).rejects.toMatchObject({ kind: "invalid-request" });
    await expect(failing(mismatch)).rejects.toMatchObject({ kind: "head-moved" });
    await expect(failing(down())).rejects.toThrow("every logs endpoint failed");
    // a place still held by any of the four would leave this one waiting for ever
    expect(await t.logs()).toEqual([]);
  });

  it("gives its place up while it waits to try every endpoint again", async () => {
    const pause = Promise.withResolvers<void>();
    const t = harness([rpc("a", ["state"])], { a: [down(), 16n] }, { retryWaitMaxMs: 30_000, pause: pause.promise });
    const paused = t.state();
    expect(await t.state()).toBe(16n);
    pause.resolve();
    expect(await paused).toBe(16n);
  });

  it("chooses the endpoint when its turn comes: one that began cooling down meanwhile is not asked", async () => {
    const refusal = Promise.withResolvers<unknown>();
    const t = harness([rpc("a", ["logs"]), rpc("b", ["logs"])], { a: [refusal.promise], b: [[]] });
    const reads = Promise.all([t.logs(), t.logs()]);
    await Bun.sleep(1);
    refusal.reject(rateLimited());
    await reads;
    expect(t.urls()).toEqual(["a", "b", "b"]);
  });
});

describe("a refusal already on its way when the cooldown began", () => {
  it("is counted, and does not lengthen the cooldown; one asked for after it began does", async () => {
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    const t = harness([rpc("a", ["head"])], { a: [first.promise, second.promise, rateLimited()] });
    const together = Promise.allSettled([t.head(), t.head()]);
    await Bun.sleep(1);
    first.reject(rateLimited());
    second.reject(rateLimited());
    await together;
    expect(t.pool.stats()[0]).toMatchObject({ errorsByKind: { "rate-limited": 2 }, coolingDownUntil: 5_000 });
    expect(t.warnings).toHaveLength(1);

    await t.head().catch(() => {});
    expect(t.pool.stats()[0]).toMatchObject({ errorsByKind: { "rate-limited": 3 }, coolingDownUntil: 10_000 });
  });

  it("is no strike towards the next cooldown either", async () => {
    const answers = [0, 1, 2, 3].map(() => Promise.withResolvers<unknown>());
    const t = harness([rpc("a", ["head"])], { a: [...answers.map(({ promise }) => promise), down()] });
    const together = Promise.allSettled([t.head(), t.head(), t.head(), t.head()]);
    await Bun.sleep(1);
    for (const answer of answers) answer.reject(down());
    await together;
    // the third failure began the cooldown and the fourth was asked for before it: two more make two strikes, not three
    await t.head().catch(() => {});
    await t.head().catch(() => {});
    expect(t.pool.stats()[0]).toMatchObject({ errorsByKind: { transient: 6 }, coolingDownUntil: 5_000 });
    expect(t.warnings).toHaveLength(1);
  });
});
