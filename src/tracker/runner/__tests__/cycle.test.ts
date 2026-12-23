import { describe, expect, it } from "bun:test";
import type { Address, Hex } from "viem";
import { getChainConfig } from "@/chains";
import { ALGEBRA_V19_FEE_EVENT } from "@/pools/algebra/core/events";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { UNISWAP_V3_SWAP_EVENT } from "@/pools/v3/protocols/uniswap/abi";
import type { RedisPublisher } from "@/redis/publisher";
import type { HeadDiscovery } from "@/tracker/discovery/head";
import { BlockLogs } from "@/tracker/logs/block-logs";
import type { HeadTracker } from "@/tracker/logs/head-tracker";
import type { BlockHeader, HeadUpdate } from "@/tracker/logs/types";
import { createTrackerMetrics } from "@/tracker/metrics/collector";
import { RpcError } from "@/tracker/providers/errors";
import type { EndpointClient } from "@/tracker/providers/endpoint-client";
import { createRpcPool } from "@/tracker/providers/pool";
import type { TokenCatalog } from "@/tracker/tokens";
import type { EffectiveWhitelist, WhitelistManager } from "@/tracker/whitelist/manager";
import { BackgroundMaintenance } from "../background-tasks";
import { runOneCycle, type CycleContext, type CycleState } from "../cycle";
import type { FamilyPublishOptions, FamilyRunner, FamilyRunners } from "../families";

const ETH = getChainConfig("ETH");
const H = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const PREV: BlockHeader = { number: 99n, hash: H(99), parentHash: H(98), timestamp: 1_699_999_988n };
const HEAD: BlockHeader = { number: 100n, hash: H(100), parentHash: H(99), timestamp: 1_700_000_000n };
const UPDATE: HeadUpdate = { kind: "advanced", previous: PREV, head: HEAD, range: { from: 100n, to: 100n } };

function fakeContext(
  runners: FamilyRunner[],
  opts: {
    onDiscovery?: () => Promise<void> | void;
    onTokens?: (addresses: readonly Address[]) => Promise<{ found: number; unreadable: number }> | { found: number; unreadable: number };
    tokens?: Map<Address, unknown>;
    syncBackground?: boolean;
    isStopping?: () => boolean;
  } = {},
): {
  ctx: CycleContext;
  state: CycleState;
  published: { family: string; skipIfUnchanged?: boolean }[];
} {
  const metrics = createTrackerMetrics("ETH");
  const published: { family: string; skipIfUnchanged?: boolean }[] = [];
  const effective: EffectiveWhitelist = { tokens: (opts.tokens ?? new Map()) as EffectiveWhitelist["tokens"], denied: new Set() };

  const tracker = {
    poll: async () => UPDATE,
    headers: () => [HEAD],
  } as unknown as HeadTracker;

  const discovery = {
    run: async () => {
      await opts.onDiscovery?.();
      return { pin: { number: 99n, hash: H(99) }, pages: 0, deployments: [] };
    },
  } as unknown as HeadDiscovery;

  const tokens = opts.onTokens
    ? ({
        update: async (addresses: Iterable<Address>) => await opts.onTokens!([...addresses]),
      } as unknown as TokenCatalog)
    : undefined;

  const whitelist = { effective: () => effective } as unknown as WhitelistManager;
  const recordPublish = (family: string, options?: FamilyPublishOptions) => {
    published.push({ family, ...(options?.skipIfUnchanged !== undefined ? { skipIfUnchanged: options.skipIfUnchanged } : {}) });
    return { kind: "published" as const, records: 0, removed: 0 };
  };
  const publisher = {
    holdTokenTable: () => {},
    publishV2: async (_s: unknown, _h: unknown, _f: unknown, options?: FamilyPublishOptions) => recordPublish("v2", options),
    publishV3: async (_s: unknown, _h: unknown, _f: unknown, options?: FamilyPublishOptions) => recordPublish("v3", options),
    publishAlgebra: async (_s: unknown, _h: unknown, options?: FamilyPublishOptions) => recordPublish("algebra", options),
  } as unknown as RedisPublisher;

  const families: FamilyRunners = {
    list: runners,
    checkpointAll() {},
    reportFields() {
      return {
        lastStep: undefined, lastV4Steps: [], lastV3Step: undefined, lastAlgebraStep: undefined,
        finalCheckpoint: undefined, finalV4Checkpoints: [], finalV3Checkpoint: undefined, finalAlgebraCheckpoint: undefined,
      };
    },
  };

  const config = { ...ETH, headPollDelayMs: undefined };
  const background = new BackgroundMaintenance({
    config,
    discovery,
    tokens,
    discoveryMetrics: metrics.stream("discovery"),
    runnerMetrics: metrics.stream("runner"),
    sync: opts.syncBackground ?? true,
    isStopping: opts.isStopping,
  });

  return {
    ctx: {
      config,
      tracker,
      metrics,
      headMetrics: metrics.stream("head"),
      background,
      whitelist,
      publisher,
      families,
      isStopping: opts.isStopping,
    },
    state: { cycles: 0, lastCycleAt: Number.NEGATIVE_INFINITY, familyFailures: {}, lastFamilyError: undefined },
    published,
  };
}

describe("concurrent cycle execution (Promise.allSettled)", () => {
  it("runs all family runners concurrently and publishes each as soon as it completes", async () => {
    // A 2-party barrier: deadlocks if runners execute sequentially!
    let entered = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });

    const makeRunner = (id: string, delayMs: number): FamilyRunner => ({
      id,
      metricName: `state:${id}`,
      async step() {
        if (++entered === 2) releaseBarrier();
        await barrier;
        if (delayMs > 0) await Bun.sleep(delayMs);
        return { step: { kind: "polled", poll: { kind: "processed" } }, head: HEAD, logLine: `${id} polled` };
      },
      async publish(pub, head, options) {
        if (id === "v2") await pub.publishV2(undefined as never, head, undefined, options);
        else await pub.publishV3(undefined as never, head, undefined, options);
      },
      checkpointNow() {},
    });

    const { ctx, state, published } = fakeContext([makeRunner("v2", 25), makeRunner("v3", 0)]);
    const outcome = await runOneCycle(ctx, state);
    expect(outcome).toBe("moved");
    // v3 finished before v2 even though v2 was listed first
    expect(published.map((p) => p.family)).toEqual(["v3", "v2"]);
    expect(ctx.metrics.snapshot().streams.find((s) => s.streamId === "runner")?.timings).toHaveProperty("steady:parallel");
  });

  it("publishes already-synced state via onProcessed before slow membership/reband updates finish, then passes skipIfUnchanged", async () => {
    const timeline: string[] = [];
    let releaseSlowUpdate!: () => void;
    const slowUpdate = new Promise<void>((resolve) => { releaseSlowUpdate = resolve; });

    const runner: FamilyRunner = {
      id: "v3",
      metricName: "state:v3",
      async step(_update, _wl, onProcessed) {
        timeline.push("logs-replayed");
        await onProcessed?.(HEAD);
        timeline.push("slow-update-start");
        await slowUpdate;
        timeline.push("slow-update-done");
        return { step: { kind: "polled", poll: { kind: "processed" } }, head: HEAD, logLine: "v3 polled" };
      },
      async publish(pub, head, options) {
        timeline.push(options?.skipIfUnchanged ? "publish-delta" : "publish-early");
        await pub.publishV3(undefined as never, head, undefined, options);
      },
      checkpointNow() {},
    };

    const { ctx, state, published } = fakeContext([runner]);
    const cyclePromise = runOneCycle(ctx, state);
    // Give microtasks a chance to run through logs-replayed -> publish-early -> slow-update-start
    await Bun.sleep(10);
    expect(timeline).toEqual(["logs-replayed", "publish-early", "slow-update-start"]);
    expect(published).toEqual([{ family: "v3" }]);

    releaseSlowUpdate();
    await cyclePromise;
    expect(timeline).toEqual(["logs-replayed", "publish-early", "slow-update-start", "slow-update-done", "publish-delta"]);
    expect(published).toEqual([{ family: "v3" }, { family: "v3", skipIfUnchanged: true }]);
  });

  it("isolates a retryable failure in one family so healthy families still publish and discovery still runs", async () => {
    let discoveryRan = false;
    const healthy: FamilyRunner = {
      id: "v2",
      metricName: "state:v2",
      async step() {
        return { step: { kind: "polled", poll: { kind: "processed" } }, head: HEAD, logLine: "v2 polled" };
      },
      async publish(pub, head, options) { await pub.publishV2(undefined as never, head, undefined, options); },
      checkpointNow() {},
    };
    const flaky: FamilyRunner = {
      id: "v3",
      metricName: "state:v3",
      async step() {
        throw new RpcError("transient endpoint timeout", { method: "eth_call", knownKind: "timeout" });
      },
      async publish() {},
      checkpointNow() {},
    };

    const { ctx, state, published } = fakeContext([healthy, flaky], { onDiscovery: () => { discoveryRan = true; } });
    ctx.background.markDiscoveryOwed();
    const outcome = await runOneCycle(ctx, state);
    expect(outcome).toBe("moved");
    expect(published).toEqual([{ family: "v2" }]);
    expect(discoveryRan).toBe(true);
    const v3Stream = ctx.metrics.snapshot().streams.find((s) => s.streamId === "state:v3");
    expect(v3Stream?.errors.timeout).toBe(1);
    // the cycle went through, so the runner counts no failed cycle: this is where the report sees it
    expect(state.familyFailures).toEqual({ v3: 1 });
    expect(state.lastFamilyError).toBe("v3: transient endpoint timeout");
  });

  it("propagates fatal (non-retryable) or stop errors immediately", async () => {
    const healthy: FamilyRunner = {
      id: "v2",
      metricName: "state:v2",
      async step() { return { step: { kind: "polled", poll: { kind: "processed" } }, head: HEAD, logLine: "v2 polled" }; },
      async publish() {},
      checkpointNow() {},
    };
    const fatal: FamilyRunner = {
      id: "algebra",
      metricName: "state:algebra",
      async step() { throw new Error("invariant violation"); },
      async publish() {},
      checkpointNow() {},
    };

    const { ctx, state } = fakeContext([healthy, fatal]);
    await expect(runOneCycle(ctx, state)).rejects.toThrow("invariant violation");

    // Retryable error while stopping must also propagate so the runner stops cleanly
    const stopping = fakeContext([
      healthy,
      {
        id: "v3",
        metricName: "state:v3",
        async step() { throw new RpcError("aborted", { method: "eth_call", knownKind: "timeout" }); },
        async publish() {},
        checkpointNow() {},
      },
    ], { isStopping: () => true });
    await expect(runOneCycle(stopping.ctx, stopping.state)).rejects.toThrow("aborted");
  });

  it("propagates when every active family fails transiently so outer cycle backoff engages", async () => {
    const fail = (id: string): FamilyRunner => ({
      id,
      metricName: `state:${id}`,
      async step() { throw new RpcError("429", { method: "eth_call", knownKind: "rate-limited" }); },
      async publish() {},
      checkpointNow() {},
    });

    const { ctx, state } = fakeContext([fail("v2"), fail("v3")]);
    await expect(runOneCycle(ctx, state)).rejects.toThrow("429");
    // counted once, by the runner, as a failed cycle
    expect(state.familyFailures).toEqual({});
  });
});

describe("background maintenance (non-blocking discovery & token catalog)", () => {
  it("does not block the hot path when discovery and token reads are slow, and coalesces overlapping triggers", async () => {
    let discoveryCalls = 0;
    let releaseFirstDiscovery!: () => void;
    const firstDiscoveryGate = new Promise<void>((resolve) => { releaseFirstDiscovery = resolve; });

    let tokenCalls = 0;
    let releaseFirstTokens!: () => void;
    const firstTokensGate = new Promise<void>((resolve) => { releaseFirstTokens = resolve; });

    const runner: FamilyRunner = {
      id: "v2",
      metricName: "state:v2",
      async step() { return { step: { kind: "polled", poll: { kind: "processed" } }, head: HEAD, logLine: "v2 polled" }; },
      async publish(pub, head, options) { await pub.publishV2(undefined as never, head, undefined, options); },
      checkpointNow() {},
    };

    const { ctx, state } = fakeContext([runner], {
      syncBackground: false,
      onDiscovery: async () => {
        if (++discoveryCalls === 1) await firstDiscoveryGate;
      },
      onTokens: async () => {
        if (++tokenCalls === 1) await firstTokensGate;
        return { found: 0, unreadable: 0 };
      },
    });

    // Run 3 cycles back-to-back while discovery #1 and tokens #1 are still stalled
    for (let i = 0; i < 3; i++) {
      ctx.background.markDiscoveryOwed();
      expect(await runOneCycle(ctx, state)).toBe("moved");
    }
    expect(state.cycles).toBe(3);
    expect(discoveryCalls).toBe(1);
    expect(tokenCalls).toBe(1);

    // Release both gates; overlapping cycles 2 & 3 should coalesce into exactly ONE follow-up each
    releaseFirstDiscovery();
    releaseFirstTokens();
    await Bun.sleep(20);
    await ctx.background.drain();

    expect(discoveryCalls).toBe(2);
    expect(tokenCalls).toBe(2);
    expect(ctx.background.lastCycle).toBeDefined();
  });

  it("isolates retryable background errors and surfaces fatal background errors on the next cycle", async () => {
    let attempt = 0;
    const runner: FamilyRunner = {
      id: "v2",
      metricName: "state:v2",
      async step() { return { step: { kind: "polled", poll: { kind: "processed" } }, head: HEAD, logLine: "v2 polled" }; },
      async publish() {},
      checkpointNow() {},
    };

    const { ctx, state } = fakeContext([runner], {
      syncBackground: false,
      onDiscovery: async () => {
        attempt++;
        if (attempt === 1) throw new RpcError("transient 429", { method: "eth_getLogs", knownKind: "rate-limited" });
        if (attempt === 2) throw new RpcError("block exceeds log limit", { method: "eth_getLogs", knownKind: "stuck-stream" });
      },
    });

    // Cycle 1: retryable discovery error is absorbed, keeps discoveryOwed=true, records metric
    ctx.background.markDiscoveryOwed();
    await runOneCycle(ctx, state);
    await Bun.sleep(10);
    expect(ctx.background.discoveryOwed).toBe(true);
    expect(ctx.metrics.snapshot().streams.find((s) => s.streamId === "discovery")?.errors["rate-limited"]).toBe(1);

    // Cycle 2: retries discovery (still owed), which hits fatal stuck-stream in background
    await runOneCycle(ctx, state);
    await Bun.sleep(10);

    // Cycle 3: checkFatal() surfaces the fatal error immediately
    await expect(runOneCycle(ctx, state)).rejects.toThrow("block exceeds log limit");
    await ctx.background.drain();
  });
});

describe("pre-seeded BlockLogs under concurrent readers", () => {
  it("coalesces concurrent first-cycle reads for different families into one eth_getLogs call", async () => {
    let calls = 0;
    const pool = createRpcPool({
      config: ETH,
      log: { warn: () => {} },
      createClient: () => ({
        getLogs: async () => {
          calls++;
          await Bun.sleep(10);
          return [];
        },
      }) as unknown as EndpointClient,
    });

    const blockLogs = new BlockLogs({
      pool,
      tracker: { headers: () => [HEAD] },
      events: [UNIV2_SYNC_EVENT, UNISWAP_V3_SWAP_EVENT, ALGEBRA_V19_FEE_EVENT],
    });

    await Promise.all([
      blockLogs.at(HEAD, { events: [UNIV2_SYNC_EVENT], strict: false }),
      blockLogs.at(HEAD, { events: [UNISWAP_V3_SWAP_EVENT], strict: false }),
      blockLogs.at(HEAD, { events: [ALGEBRA_V19_FEE_EVENT], strict: false }),
    ]);

    expect(calls).toBe(1);
  });
});
