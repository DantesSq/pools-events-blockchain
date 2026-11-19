import { describe, expect, it } from "bun:test";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import type { BlockHeader } from "../../logs/types";
import { RpcError } from "../../providers/errors";
import { createTrackerMetrics } from "../../metrics/collector";
import { HeadTracker } from "../../logs/head-tracker";
import { StatePoller } from "../poll";
import { StateStream } from "../stream";
import { branch, chainHarness, hash, pair } from "./fixtures/chain";

function setup(initial = branch(12), options: { cursor?: BlockHeader; range?: number; reorgDepth?: number; streamDepth?: number } = {}) {
  const t = chainHarness(initial, options);
  let failAt: string | undefined;
  const stream = new StateStream({
    scope: { chain: "ETH", family: "v2", stream: "v2" },
    reorgDepth: options.streamDepth ?? t.config.reorgDepth,
    initial: { cursor: options.cursor ?? initial[9]!, states: new Map([[pair, { events: [] as string[] }]]) },
    decodeLog: (entry) => ({ poolId: entry.address, event: entry.blockHash }),
    applyEvent: (draft, event) => {
      draft.events.push(event);
      if (event === failAt) throw new Error("Injected reducer failure");
      return draft;
    },
  });
  const metrics = createTrackerMetrics("ETH").stream("test:poll");
  const tracker = new HeadTracker({ pool: t.pool, config: t.config });
  const poller = new StatePoller({ pool: t.pool, tracker, config: t.config, stream, metrics,
    request: { streamId: "test:poll", shape: "address", address: pair, event: UNIV2_SYNC_EVENT },
  });
  return { ...t, tracker, stream, poller, metrics, failAt: (value?: string) => { failAt = value; } };
}

/** The poller's own header requests in one cycle driven by a shared head update, as the runner does. */
async function headerRequests(t: ReturnType<typeof setup>) {
  const update = await t.tracker.poll();
  const before = t.blockCalls.length;
  await t.poller.poll(update);
  return t.blockCalls.slice(before).map(({ query }) => query.blockNumber);
}

describe("state polling", () => {
  it("deduplicates initialization and records the head without fetching logs", async () => {
    const t = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    t.onBlock(async (_endpoint, query) => { if (query.blockTag) await gate; });
    const before = t.stream.snapshot();
    const first = t.poller.poll();
    expect(t.poller.poll()).toBe(first);
    release();
    expect(await first).toMatchObject({ kind: "initialized", head: { number: 12n } });
    expect(t.metrics.snapshot().polls).toBe(1);
    expect(t.logCalls).toEqual([]);
    expect(t.stream.snapshot()).toEqual(before);
  });

  it("catches up on an unchanged head, including empty pages, then fetches no duplicate logs", async () => {
    const t = setup();
    t.empty.add(10n); t.empty.add(11n);
    await t.poller.poll();
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", pages: 2, appliedLogs: 1, cursor: { number: 12n } });
    expect(t.logCalls.map(({ from, to }) => [from, to])).toEqual([[10n, 11n], [12n, 12n]]);
    expect(t.stream.getState(pair)!.events).toEqual([branch(12)[12]!.hash]);
    const before = t.stream.snapshot();
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", pages: 0, appliedLogs: 0 });
    expect(t.logCalls).toHaveLength(2);
    expect(t.metrics.snapshot()).toMatchObject({ polls: 3, pages: 2, logs: 1, appliedLogs: 1, lagBlocks: 0n,
      status: { stale: false } });
    expect(t.stream.snapshot()).toEqual(before);
  });

  it("takes the cursor check from the journal and pins each range page on the chain", async () => {
    const t = setup();
    await headerRequests(t);
    // page 10..11: its end, then the head; page 12..12: its end, which is the head
    expect(await headerRequests(t)).toEqual([11n, 12n, 12n]);
    expect(t.stream.cursor().number).toBe(12n);
    expect(await headerRequests(t)).toEqual([]);
  });

  it("asks the network for a cursor older than the journal", async () => {
    const t = setup(branch(20));
    await headerRequests(t);
    expect((await headerRequests(t))[0]).toBe(9n);
    expect(t.stream.cursor().number).toBe(20n);
  });

  it("replays the complete cursor-to-head gap beyond journal depth", async () => {
    const t = setup();
    await t.poller.poll();
    const later = branch(20);
    t.setAll(later);
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", pages: 6, cursor: { number: 20n } });
    expect(t.stream.getState(pair)!.events).toEqual(later.slice(10).map((header) => header.hash));
    expect(t.logCalls[0]!.from).toBe(10n);
  });

  it("pauses for a lagging endpoint without applying logs", async () => {
    const t = setup();
    await t.poller.poll();
    t.setChain(0, branch(11));
    expect(await t.poller.poll()).toMatchObject({ kind: "waiting", reason: "behind" });
    expect(t.poller.status()).toEqual({ stale: true, reason: "behind" });
    expect(t.logCalls).toEqual([]);
    expect(t.stream.cursor().number).toBe(9n);
  });

  it("waits when the initial observed head is below the restored cursor", async () => {
    const t = setup(branch(10), { cursor: branch(12)[12]! });
    await t.poller.poll();
    expect(await t.poller.poll()).toMatchObject({ kind: "waiting", reason: "head-behind-cursor" });
    expect(t.poller.status()).toEqual({ stale: true, reason: "head-behind-cursor" });
    expect(t.logCalls).toEqual([]);
  });

  for (const ancestor of [11, 9]) it(`rolls back through ancestor ${ancestor} before applying the replacement branch`, async () => {
    const initial = branch(12);
    const t = setup(initial);
    await t.poller.poll(); await t.poller.poll();
    const fork = branch(13, "fork", initial.slice(0, ancestor + 1));
    t.setAll(fork);
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", removedBlocks: BigInt(12 - ancestor) });
    expect(t.metrics.snapshot()).toMatchObject({ reorgs: 1, lastReorgDepth: BigInt(12 - ancestor) });
    expect(t.stream.getState(pair)!.events).toEqual(fork.slice(10).map((header) => header.hash));
  });

  it("requires two observations before committing a lower-head reorg", async () => {
    const initial = branch(12);
    const t = setup(initial);
    await t.poller.poll(); await t.poller.poll();
    const before = t.stream.snapshot();
    const count = t.logCalls.length;
    const fork = branch(11, "fork", initial.slice(0, 11));
    t.setAll(fork);
    expect(await t.poller.poll()).toMatchObject({ kind: "waiting", reason: "pending-confirmation" });
    expect(t.poller.status()).toEqual({ stale: true, reason: "pending-confirmation" });
    expect(t.stream.snapshot()).toEqual(before);
    expect(t.logCalls).toHaveLength(count);
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", removedBlocks: 2n, cursor: { number: 11n, hash: fork[11]!.hash } });
    expect(t.stream.getState(pair)!.events).toEqual(fork.slice(10).map((header) => header.hash));
  });

  it("does not roll back to a stale endpoint's orphaned lower head", async () => {
    const initial = branch(12);
    const t = setup(initial);
    await t.poller.poll(); await t.poller.poll();
    const before = t.stream.snapshot();
    t.setChain(0, branch(11, "orphan", initial.slice(0, 11)));
    expect(await t.poller.poll()).toMatchObject({ kind: "retry", reason: "head-moved" });
    expect(t.stream.snapshot()).toEqual(before);
    expect(t.pool.stats().every((endpoint) => endpoint.coolingDownUntil === null)).toBe(true);
  });

  it("handles a reorg above a catching-up cursor without rolling it forward to the ancestor", async () => {
    const initial = branch(12);
    const t = setup(initial);
    await t.poller.poll();
    const fork = branch(13, "fork", initial.slice(0, 12));
    t.setAll(fork);
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", removedBlocks: 0n });
    expect(t.logCalls[0]!.from).toBe(10n);
    expect(t.stream.getState(pair)!.events).toEqual(fork.slice(10).map((header) => header.hash));
  });

  it("withholds a fallback page after journal mismatch and polls the head before retrying", async () => {
    const t = setup();
    await t.poller.poll();
    const before = t.stream.snapshot();
    t.onLogs((endpoint, _query, logs) => endpoint === 0 ? logs.map((entry) => ({ ...entry, blockHash: hash("orphan") })) : logs);
    expect(await t.poller.poll()).toMatchObject({ kind: "retry", pages: 0 });
    expect(t.logCalls.map(({ endpoint }) => endpoint)).toEqual([0, 1]);
    expect(t.stream.snapshot()).toEqual(before);
    expect(t.pool.stats().every((endpoint) => endpoint.coolingDownUntil === null)).toBe(true);
    t.onLogs(undefined);
    const start = t.timeline.length;
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", cursor: { number: 12n } });
    expect(t.timeline[start]).toBe("head");
    expect(t.logCalls[2]!.from).toBe(10n);
  });

  it("preserves committed pages when the head moves during a later fetch and resumes on the new branch", async () => {
    const initial = branch(12);
    const t = setup(initial, { range: 1 });
    await t.poller.poll();
    const fork = branch(12, "fork", initial.slice(0, 11));
    t.onLogs((_endpoint, query, logs) => { if (query.fromBlock === 11n) t.setAll(fork); return logs; });
    expect(await t.poller.poll()).toMatchObject({ kind: "retry", pages: 1, cursor: { number: 10n } });
    expect(t.stream.getState(pair)!.events).toEqual([initial[10]!.hash]);
    t.onLogs(undefined);
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", pages: 2 });
    expect(t.stream.getState(pair)!.events).toEqual(fork.slice(10).map((header) => header.hash));
  });

  it("preserves the cursor after failed historical witness reads and can retry", async () => {
    const initial = branch(16);
    const t = setup(initial, { reorgDepth: 2 });
    await t.poller.poll();
    // page 10..11 lies below the reorg window, so its only witness read is its end header
    t.onBlock((_endpoint, query) => query.blockNumber === 11n ? null : undefined);
    const before = t.stream.snapshot();
    await expect(t.poller.poll()).rejects.toMatchObject({ kind: "behind-head" });
    expect(t.stream.snapshot()).toEqual(before);
    t.onBlock(undefined);
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", cursor: { number: 16n } });
    expect(t.blockCalls.filter(({ query }) => query.blockHash !== undefined && query.blockHash === initial[10]!.hash)).toEqual([]);
  });

  it("latches checkpoint recovery when the head journal has no common ancestor", async () => {
    const t = setup();
    await t.poller.poll(); await t.poller.poll();
    const before = t.stream.snapshot();
    t.setAll(branch(13, "unrelated"));
    const result = await t.poller.poll();
    expect(result).toMatchObject({ kind: "recovery-required", reason: "no-common-ancestor" });
    expect(t.poller.status()).toEqual({ stale: true, reason: "recovery-required" });
    const calls = t.timeline.length;
    t.setAll(branch(12));
    expect(await t.poller.poll()).toBe(result);
    expect(t.timeline).toHaveLength(calls);
    expect(t.poller.status()).toEqual({ stale: true, reason: "recovery-required" });
    expect(t.stream.snapshot()).toEqual(before);
  });

  it("latches recovery when the stream lacks enough undo history", async () => {
    const initial = branch(12);
    const t = setup(initial, { streamDepth: 1 });
    await t.poller.poll(); await t.poller.poll();
    t.setAll(branch(13, "fork", initial.slice(0, 11)));
    const result = await t.poller.poll();
    expect(result).toMatchObject({ kind: "recovery-required", reason: "outside-retention" });
    expect(await t.poller.poll()).toBe(result);
    expect(t.stream.cursor().number).toBe(12n);
  });

  it("rejects a noncanonical restored cursor without fetching any logs", async () => {
    const t = setup(branch(12), { cursor: { ...branch(12)[9]!, hash: hash("old checkpoint") } });
    await t.poller.poll();
    const result = await t.poller.poll();
    expect(result).toMatchObject({ kind: "recovery-required", reason: "cursor-mismatch" });
    expect(await t.poller.poll()).toBe(result);
    expect(t.logCalls).toEqual([]);
    // the journal holds block 9: its disagreement with the cursor needs no request
    expect(t.blockCalls.filter(({ query }) => query.blockNumber === 9n)).toEqual([]);
  });

  for (const kind of ["stuck-stream", "invalid-request", "execution"] as const) {
    it(`propagates ${kind} without retrying another endpoint`, async () => {
      const t = setup();
      await t.poller.poll();
      t.onLogs(() => { throw new RpcError("Injected terminal error", { method: "eth_getLogs", knownKind: kind }); });
      await expect(t.poller.poll()).rejects.toMatchObject({ kind });
      expect(t.poller.status()).toEqual({ stale: true, reason: "error" });
      expect(t.logCalls).toHaveLength(1);
      expect(t.stream.cursor().number).toBe(9n);
    });
  }

  it("releases poll deduplication after reducer failure and retries only uncommitted pages", async () => {
    const initial = branch(12);
    const t = setup(initial, { range: 1 });
    await t.poller.poll();
    t.failAt(initial[11]!.hash);
    await expect(t.poller.poll()).rejects.toThrow("Injected reducer failure");
    expect(t.stream.cursor().number).toBe(10n);
    t.failAt();
    expect(await t.poller.poll()).toMatchObject({ kind: "processed", pages: 2 });
    expect(t.logCalls.map(({ from }) => from)).toEqual([10n, 11n, 11n, 12n]);
    expect(t.stream.getState(pair)!.events).toEqual(initial.slice(10).map((header) => header.hash));
  });
});
