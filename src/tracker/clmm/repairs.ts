import { MAX_TICK, MIN_TICK } from "@/pools/v4/core/tick-math";
import type { PoolId } from "../state/undo-journal";
import type { LiquidityState } from "./band";
import type { BandWidth } from "./band-width";

export type Repairs = { inconsistent: PoolId[]; drifted: PoolId[] };

/**
 * Tracked pools that stay eligible but need a new read. `inconsistent`: the state itself is not
 * trusted. `drifted`: the price has moved so far that the band asked for around it no longer fits
 * inside the band held; price and liquidity are still exact, only the depth on one side is short.
 */
export function planRepairs(states: ReadonlyMap<PoolId, LiquidityState>, eligible: ReadonlyMap<PoolId, { band: BandWidth }>): Repairs {
  const inconsistent: PoolId[] = [];
  const drifted: PoolId[] = [];
  for (const [poolId, state] of states) {
    const asked = eligible.get(poolId)?.band;
    if (!asked) continue;
    const { band, tick } = state;
    if (state.inconsistent || !band) { inconsistent.push(poolId); continue; }
    if (Math.max(tick + asked.below, MIN_TICK) < band.lower || Math.min(tick + asked.above, MAX_TICK) > band.upper) drifted.push(poolId);
  }
  return { inconsistent, drifted };
}
