import { describe, expect, it } from "bun:test";
import { findDeficitSteps } from "../reconcile";

/** deficit staircase from the blocks where pairs are missing (a block may repeat) */
function staircase(missingAt: bigint[]) {
  let reads = 0;
  const deficitAt = async (block: bigint) => (reads++, BigInt(missingAt.filter((b) => b <= block).length));
  return { deficitAt, reads: () => reads };
}

describe("findDeficitSteps", () => {
  it("finds nothing when the registry is complete", async () => {
    expect(await findDeficitSteps(staircase([]).deficitAt, 10_000_835n, 26_000_000n)).toEqual([]);
  });

  it("locates every block with a missing pair, in order", async () => {
    const missing = [10_000_900n, 14_555_001n, 14_555_002n, 25_999_999n];
    expect(await findDeficitSteps(staircase(missing).deficitAt, 10_000_835n, 26_000_000n)).toEqual(
      missing.map((block) => ({ block, count: 1n }))
    );
  });

  it("reports several pairs missing from ONE block as one step", async () => {
    const steps = await findDeficitSteps(staircase([500n, 500n, 500n, 900n]).deficitAt, 0n, 1_000n);
    expect(steps).toEqual([{ block: 500n, count: 3n }, { block: 900n, count: 1n }]);
  });

  it("handles the edges of the range", async () => {
    const steps = await findDeficitSteps(staircase([100n, 200n]).deficitAt, 100n, 200n);
    expect(steps).toEqual([{ block: 100n, count: 1n }, { block: 200n, count: 1n }]);
  });

  it("is logarithmic — ~25 reads per missing pair across all of mainnet", async () => {
    const probe = staircase([12_000_000n, 18_000_000n, 22_000_000n, 25_000_000n]);
    await findDeficitSteps(probe.deficitAt, 10_000_835n, 26_000_000n);
    expect(probe.reads()).toBeLessThan(4 * 27 + 2);
  });

  it("refuses a registry that holds MORE pairs than the chain — that is not a gap to fill", async () => {
    await expect(findDeficitSteps(async () => -2n, 0n, 100n)).rejects.toThrow("2 MORE pairs");
  });
});
