import { describe, expect, it } from "bun:test";
import { HeadTracker } from "../../logs/head-tracker";
import { createTrackerMetrics } from "../../metrics/collector";
import { branch, chainHarness } from "../../state/__tests__/fixtures/chain";
import { discoveryReady } from "../discovery-ready";
import { pollHead } from "../heads";

function setup(confirmations = 2) {
  const initial = branch(12);
  const harness = chainHarness(initial, { reorgDepth: 3 });
  const metrics = createTrackerMetrics("ETH").stream("head");
  const tracker = new HeadTracker({ pool: harness.pool, config: harness.config });
  return { ...harness, metrics, tracker, config: { ...harness.config, discoveryConfirmations: confirmations }, initial };
}

/** the runner's per-cycle check: one head observation, then whether discovery may run on it */
async function ready(t: ReturnType<typeof setup>): Promise<boolean> {
  const update = await pollHead(t.tracker, t.metrics);
  return update !== undefined && discoveryReady(update, t.config);
}

describe("head poll and discovery horizon", () => {
  it("measures shallow reorgs and permits discovery behind the confirmation horizon", async () => {
    const t = setup();
    expect(await ready(t)).toBe(true);
    t.setAll(branch(13, "fork", t.initial.slice(0, 12)));
    expect(await ready(t)).toBe(true);
    expect(t.metrics.snapshot()).toMatchObject({ reorgs: 1, lastReorgDepth: 1n });
  });
  it("stops for coverage review when a reorg exceeds confirmations", async () => {
    const t = setup(1);
    await ready(t);
    t.setAll(branch(13, "fork", t.initial.slice(0, 11)));
    await expect(ready(t)).rejects.toThrow("coverage needs review");
    expect(t.metrics.snapshot()).toMatchObject({ reorgs: 1, maxReorgDepth: 2n });
  });
  it("waits for the next poll when an orphaned lower observation fails independent verification", async () => {
    const t = setup(); await ready(t);
    t.setChain(0, branch(11, "orphan", t.initial.slice(0, 11)));
    expect(await ready(t)).toBe(false);
    expect(t.metrics.snapshot().errors["head-moved"]).toBe(1);
    expect(t.pool.stats().every((entry) => entry.coolingDownUntil === null)).toBe(true);
    t.setAll(branch(13));
    expect(await ready(t)).toBe(true);
  });
  it("skips discovery while the head stands still", async () => {
    const t = setup();
    expect(await ready(t)).toBe(true);
    expect(await ready(t)).toBe(false);
    t.setAll(branch(13));
    expect(await ready(t)).toBe(true);
  });
  it("does not count an unconfirmed lower fork as a committed reorg", async () => {
    const t = setup(); await ready(t);
    t.setAll(branch(11, "fork", t.initial.slice(0, 11)));
    expect(await ready(t)).toBe(false);
    expect(t.metrics.snapshot().reorgs).toBe(0);
    expect(await ready(t)).toBe(true);
    expect(t.metrics.snapshot().reorgs).toBe(1);
  });
});
