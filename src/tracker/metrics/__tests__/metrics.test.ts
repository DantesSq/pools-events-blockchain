import { describe, expect, it } from "bun:test";
import { createTrackerMetrics } from "../collector";
import { startMetricsReporter } from "../report";
import { branch, chainHarness } from "../../state/__tests__/fixtures/chain";

describe("tracker metrics", () => {
  it("keeps reorg observations per stream and counts full depth rather than retained headers", () => {
    let now = 100;
    const metrics = createTrackerMetrics("ETH", () => now);
    const a = metrics.stream("a");
    const b = metrics.stream("b");
    const blocks = branch(20);
    a.head({ kind: "reorg", previous: blocks[20]!, ancestor: blocks[10]!, head: blocks[18]!,
      range: { from: 11n, to: 18n }, removed: [blocks[20]!], added: [blocks[18]!] });
    a.page(8, 3);
    a.state(blocks[15]!, { stale: true, reason: "catching-up" });
    now += 60_000;
    expect(a.snapshot()).toMatchObject({ reorgs: 1, lastReorgDepth: 10n, maxReorgDepth: 10n,
      pages: 1, logs: 8, appliedLogs: 3, lagBlocks: 3n });
    expect(b.snapshot().reorgs).toBe(0);
    expect(metrics.snapshot().elapsedMs).toBe(60_000);
    const { rssMb, heapUsedMb } = metrics.snapshot().memory;
    expect(rssMb).toBeGreaterThan(0);
    expect(heapUsedMb).toBeGreaterThan(0);
    a.snapshot().errors.other = 42;
    expect(a.snapshot().errors).toEqual({});
    expect(metrics.stream("a")).toBe(a);
  });

  it("keeps a count, total and maximum per timed label", () => {
    const stream = createTrackerMetrics("ETH").stream("a");
    stream.time("polled:processed", 120);
    stream.time("polled:processed", 80);
    stream.time("snapshotted", 9_000);
    expect(stream.snapshot().timings).toEqual({
      "polled:processed": { count: 2, totalMs: 200, maxMs: 120 },
      snapshotted: { count: 1, totalMs: 9_000, maxMs: 9_000 },
    });
    stream.snapshot().timings.snapshotted!.count = 42;
    expect(stream.snapshot().timings.snapshotted!.count).toBe(1);
  });

  it("serializes bigint values and isolates logging failure from later reports", () => {
    const metrics = createTrackerMetrics("ETH");
    const { pool } = chainHarness(branch(12));
    let fail = true;
    const lines: string[] = [];
    const reporter = startMetricsReporter({ metrics, pool, write(line) {
      if (fail) throw new Error("Output unavailable");
      lines.push(line);
    } });
    try {
      metrics.stream("a").state(branch(12)[12]!, { stale: true, reason: "initializing" });
      expect(reporter.flush()).toBe(false);
      fail = false;
      expect(reporter.flush()).toBe(true);
      expect(JSON.parse(lines[0]!)).toMatchObject({ reportingFailures: 1, streams: [{ cursor: { number: "12" } }] });
    } finally { reporter.stop(); }
  });

  it("stops its periodic output", async () => {
    const lines: string[] = [];
    const reporter = startMetricsReporter({ metrics: createTrackerMetrics("ETH"),
      pool: chainHarness(branch(12)).pool, intervalMs: 5, write: (line) => { lines.push(line); } });
    await Bun.sleep(25);
    reporter.stop();
    const count = lines.length;
    expect(count).toBeGreaterThan(0);
    await Bun.sleep(20);
    expect(lines).toHaveLength(count);
  });
});
