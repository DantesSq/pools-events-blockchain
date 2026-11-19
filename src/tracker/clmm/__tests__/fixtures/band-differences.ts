import type { TickBand } from "../../band";

/** Where a tracked band differs from the chain's: its bounds, which ticks it holds, and each tick's liquidity. */
export function bandDifferences(held: TickBand, chain: TickBand): string[] {
  const fields: string[] = [];
  if (held.lower !== chain.lower || held.upper !== chain.upper) fields.push("band bounds");
  if (held.sorted.join() !== chain.sorted.join()) fields.push("band ticks");
  for (const tick of new Set([...held.sorted, ...chain.sorted])) {
    const mine = held.ticks.get(tick);
    const theirs = chain.ticks.get(tick);
    if (mine?.liquidityGross !== theirs?.liquidityGross || mine?.liquidityNet !== theirs?.liquidityNet) fields.push(`tick ${tick}`);
  }
  return fields;
}
