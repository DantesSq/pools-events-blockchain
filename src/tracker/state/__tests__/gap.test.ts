import { describe, expect, it } from "bun:test";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { HeadTracker } from "../../logs/head-tracker";
import { StatePoller, type GapAction, type StateGap } from "../poll";
import { StateStream } from "../stream";
import { branch, chainHarness, pair } from "./fixtures/chain";

function setup(options: { threshold?: number; onGap?: (gap: StateGap) => GapAction | Promise<GapAction> } = {}) {
  const chain = branch(12);
  const t = chainHarness(chain, { range: 1 });
  const config = { ...t.config, stateGapThresholdBlocks: options.threshold ?? 2 };
  const stream = new StateStream({
    scope: { chain: "ETH", family: "v2", stream: "v2" },
    reorgDepth: config.reorgDepth,
    initial: { cursor: chain[9]!, states: new Map([[pair, { events: [] as string[] }]]) },
    decodeLog: (entry) => ({ poolId: entry.address, event: entry.blockHash }),
    applyEvent(draft, event) { draft.events.push(event); return draft; },
  });
  const poller = new StatePoller({ pool: t.pool, tracker: new HeadTracker({ pool: t.pool, config }), config, stream, onGap: options.onGap,
    request: { streamId: "test:gap", shape: "address", address: pair, event: UNIV2_SYNC_EVENT },
  });
  return { ...t, chain, stream, poller };
}

describe("state gaps", () => {
  for (const threshold of [2, 3, 4]) it(`invokes the policy only when lag strictly exceeds threshold ${threshold}`, async () => {
    const gaps: StateGap[] = [];
    const t = setup({ threshold, onGap: (gap) => { gaps.push(gap); return "replay"; } });
    await t.poller.poll();
    expect(gaps).toEqual([]);
    expect(t.poller.status()).toEqual({ stale: true, reason: "initializing" });
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", pages: 3 });
    expect(gaps).toHaveLength(threshold < 3 ? 1 : 0);
    if (gaps.length) expect(gaps[0]).toMatchObject({
      scope: t.stream.scope, cursor: { number: 9n }, head: { number: 12n }, range: { from: 10n, to: 12n },
    });
    expect(t.poller.status()).toEqual({ stale: false, head: t.stream.cursor() });
  });

  it("replays an above-threshold gap by default without skipping any block", async () => {
    const t = setup({ threshold: 0 });
    await t.poller.poll();
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", pages: 3 });
    expect(t.logCalls.map(({ from, to }) => [from, to])).toEqual([[10n, 10n], [11n, 11n], [12n, 12n]]);
    expect(t.stream.getState(pair)!.events).toEqual(t.chain.slice(10).map((header) => header.hash));
  });

  it("stays stale while a shared asynchronous policy is pending and throughout page application", async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const called = new Promise<void>((resolve) => { entered = resolve; });
    let calls = 0;
    const t = setup({ onGap: async (gap) => {
      calls++;
      expect([gap, gap.scope, gap.cursor, gap.head, gap.range].every(Object.isFrozen)).toBe(true);
      entered();
      await gate;
      return "replay" as const;
    } });
    await t.poller.poll();
    const before = t.stream.snapshot();
    const poll = t.poller.poll();
    await called;
    expect(t.poller.poll()).toBe(poll);
    expect(t.poller.status()).toEqual({ stale: true, reason: "catching-up" });
    expect(t.stream.snapshot()).toEqual(before);
    expect(t.logCalls).toEqual([]);
    t.onLogs((_endpoint, _query, logs) => {
      expect(t.poller.status()).toEqual({ stale: true, reason: "catching-up" });
      return logs;
    });
    release();
    expect(await poll).toMatchObject({ kind: "processed" });
    expect(calls).toBe(1);
    expect(t.poller.status()).toEqual({ stale: false, head: t.stream.cursor() });
  });

  it("latches a snapshot request without applying logs or advancing the cursor", async () => {
    let calls = 0;
    const t = setup({ onGap: () => { calls++; return "resnapshot"; } });
    await t.poller.poll();
    const before = t.stream.snapshot();
    const result = await t.poller.poll();
    expect(result).toMatchObject({ kind: "snapshot-required", cursor: before.cursor, head: { number: 12n }, range: { from: 10n, to: 12n } });
    expect(t.poller.status()).toEqual({ stale: true, reason: "snapshot-required" });
    expect(t.logCalls).toEqual([]);
    expect(t.stream.snapshot()).toEqual(before);
    const requests = t.timeline.length;
    t.setAll(branch(14));
    expect(await t.poller.poll()).toBe(result);
    expect(t.timeline).toHaveLength(requests);
    expect(calls).toBe(1);
    expect(t.poller.status()).toEqual({ stale: true, reason: "snapshot-required" });
  });

  for (const action of ["replay", "resnapshot"] as const) {
    it(`discards a ${action} decision if the head changed while the policy was waiting`, async () => {
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const called = new Promise<void>((resolve) => { entered = resolve; });
      let calls = 0;
      const t = setup({ onGap: async () => { calls++; entered(); await gate; return action; } });
      await t.poller.poll();
      const before = t.stream.snapshot();
      const poll = t.poller.poll();
      await called;
      const fork = branch(12, "fork", t.chain.slice(0, 10));
      t.setAll(fork);
      release();
      expect(await poll).toMatchObject({ kind: "retry", reason: "head-moved", pages: 0 });
      expect(t.poller.status()).toEqual({ stale: true, reason: "head-moved" });
      expect(t.stream.snapshot()).toEqual(before);
      expect(t.logCalls).toEqual([]);
      expect(t.pool.stats().every((endpoint) => endpoint.coolingDownUntil === null)).toBe(true);
      expect(await t.poller.poll()).toMatchObject({ kind: action === "replay" ? "processed" : "snapshot-required" });
      expect(calls).toBe(2);
    });
  }

  it("propagates policy failures, keeps state stale, and allows a later attempt", async () => {
    let fail = true;
    const t = setup({ onGap: () => { if (fail) throw new Error("Policy unavailable"); return "replay"; } });
    await t.poller.poll();
    const before = t.stream.snapshot();
    await expect(t.poller.poll()).rejects.toThrow("Policy unavailable");
    expect(t.poller.status()).toEqual({ stale: true, reason: "error" });
    expect(t.stream.snapshot()).toEqual(before);
    expect(t.logCalls).toEqual([]);
    fail = false;
    expect(await t.poller.poll()).toMatchObject({ kind: "processed" });
    expect(t.poller.status().stale).toBe(false);
  });

  it("rejects an invalid policy action without silently replaying", async () => {
    const t = setup({ onGap: () => "skip" as GapAction });
    await t.poller.poll();
    await expect(t.poller.poll()).rejects.toThrow("Invalid state gap action");
    expect(t.logCalls).toEqual([]);
    expect(t.stream.cursor().number).toBe(9n);
    expect(t.poller.status()).toEqual({ stale: true, reason: "error" });
  });

  it("evaluates the gap after rollback using the restored cursor", async () => {
    const gaps: StateGap[] = [];
    const t = setup({ onGap: (gap) => { gaps.push(gap); return "replay"; } });
    await t.poller.poll(); await t.poller.poll();
    t.setAll(branch(14, "fork", t.chain.slice(0, 11)));
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", removedBlocks: 2n });
    expect(gaps[1]).toMatchObject({ cursor: { number: 10n }, head: { number: 14n }, range: { from: 11n, to: 14n } });
    expect(t.poller.status()).toEqual({ stale: false, head: t.stream.cursor() });
  });

  it("rechecks policy with the remaining range after partial progress and a failure", async () => {
    const gaps: StateGap[] = [];
    const t = setup({ threshold: 0, onGap: (gap) => { gaps.push(gap); return "replay"; } });
    await t.poller.poll();
    t.onLogs((_endpoint, query, logs) => { if (query.fromBlock === 11n) throw new Error("fetch failed"); return logs; });
    await expect(t.poller.poll()).rejects.toThrow();
    expect(t.stream.cursor().number).toBe(10n);
    expect(t.poller.status()).toEqual({ stale: true, reason: "error" });
    t.onLogs(undefined);
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", pages: 2 });
    expect(gaps.map((gap) => gap.range)).toEqual([{ from: 10n, to: 12n }, { from: 11n, to: 12n }]);
  });

  it("marks previously fresh state stale while the next head check is pending", async () => {
    const t = setup();
    await t.poller.poll(); await t.poller.poll();
    const fresh = t.poller.status();
    expect(fresh.stale).toBe(false);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    t.onBlock(async (_endpoint, query) => { if (query.blockTag) await gate; });
    const poll = t.poller.poll();
    expect(t.poller.status()).toEqual({ stale: true, reason: "checking-head" });
    release();
    await poll;
    expect(t.poller.status()).toEqual(fresh);
  });

  for (const threshold of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    it(`rejects invalid threshold ${threshold}`, () => {
      expect(() => setup({ threshold })).toThrow("Invalid state gap threshold");
    });
  }
});
