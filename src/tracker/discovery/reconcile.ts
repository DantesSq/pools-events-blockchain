/**
 * Finds the exact blocks where a v2 registry is missing pairs, WITHOUT crawling the chain.
 *
 * `deficitAt(B) = factory.allPairsLength() at block B  −  registry pairs created at or before B`.
 * A factory only ever appends and a registry row never predates its pair, so the deficit is
 * non-decreasing in B — a staircase. Each step up is a block in which the chain created a pair the
 * registry does not have, and each step is found by binary search: ~log2(range) archive reads per
 * missing pair, instead of thousands of `eth_getLogs` windows.
 *
 * It exists because a subgraph can silently skip a pair it cannot index (a token whose metadata
 * calls revert, typically). The exact count check DETECTS that; this LOCATES it, so the pair can
 * be read from its own `PairCreated` log.
 *
 * Assumes the registry holds no pair the chain lacks (`extra` = 0 in the sampled windows). An
 * invented row would mask a missing one; the final recount after repair is what catches that.
 */
export async function findDeficitSteps(
  deficitAt: (block: bigint) => Promise<bigint>,
  from: bigint,
  to: bigint
): Promise<{ block: bigint; count: bigint }[]> {
  const total = await deficitAt(to);
  if (total < 0n) throw new Error(`registry holds ${-total} MORE pairs than the chain at block ${to}`);

  const steps: { block: bigint; count: bigint }[] = [];
  let found = 0n; // deficit already explained
  let low = from;

  while (found < total) {
    // smallest block in [low, to] whose deficit exceeds what is already explained
    let lo = low;
    let hi = to;
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      if ((await deficitAt(mid)) > found) hi = mid;
      else lo = mid + 1n;
    }
    const here = await deficitAt(lo);
    steps.push({ block: lo, count: here - found }); // several pairs can be missing from ONE block
    found = here;
    low = lo + 1n;
  }
  return steps;
}
