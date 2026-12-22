import type { Address } from "viem";
import type { ChainConfig } from "@/chains/types";
import type { BlockRef } from "@/tracker/discovery/types";
import type { RpcPool } from "@/tracker/providers/pool";
import { stateFamilies } from "@/tracker/runner/state-families";
import { algebraVenueBySourceId } from "@/pools/algebra/protocols/registry";
import { readAlgebraSnapshot } from "@/tracker/algebra/snapshot";
import { readV2Reserves } from "@/tracker/v2/snapshot";
import { readV3Snapshot } from "@/tracker/v3/snapshot";
import { readV4Snapshot } from "@/tracker/v4/snapshot";
import type { FamilyPool } from "@/tracker/whitelist/connector-links";
import { poolKey } from "./candidates";
import { clmmPrice, TWO_PERCENT_TICKS, v2Price, type PoolPrice } from "./depth";

const BAND = { below: -TWO_PERCENT_TICKS, above: TWO_PERCENT_TICKS };

/**
 * Each pool's price at one block, a v3 or v4 pool's with every initialized tick within 2%, read as
 * the tracker's snapshot reads them. A pool whose read failed, or that has no price, is left out and
 * counted in `unread`.
 */
export async function readPrices(pool: RpcPool, config: ChainConfig, pools: readonly FamilyPool[], at: Readonly<BlockRef>): Promise<{ prices: Map<string, PoolPrice>; unread: number }> {
  const prices = new Map<string, PoolPrice>();
  const v2 = pools.filter(({ family }) => family === "v2");
  if (v2.length > 0) {
    const { states } = await readV2Reserves(pool, config, v2.map(({ poolId }) => poolId), at);
    for (const entry of v2) {
      const state = states.get(entry.poolId);
      const price = state && v2Price(state.reserve0, state.reserve1);
      if (price) prices.set(poolKey(entry), price);
    }
  }
  const v3 = pools.filter(({ family }) => family === "v3");
  if (v3.length > 0) {
    const requests = v3.map(({ poolId, tickSpacing, fee }) => ({ poolId, tickSpacing: tickSpacing!, fee: fee!, band: BAND }));
    const { states } = await readV3Snapshot(pool, config.multicall3, requests, at);
    for (const entry of v3) {
      const state = states.get(entry.poolId);
      const price = state && clmmPrice(state);
      if (price) prices.set(poolKey(entry), price);
    }
  }
  const algebra = pools.filter(({ family }) => family === "algebra");
  if (algebra.length > 0) {
    const requests = algebra.flatMap(({ poolId, sourceAddress }) => {
      const venue = algebraVenueBySourceId(config.chain, sourceAddress);
      return venue ? [{ poolId, variant: venue.protocol.variant, band: BAND }] : [];
    });
    const { states } = await readAlgebraSnapshot(pool, config.multicall3, requests, at);
    for (const entry of algebra) {
      const state = states.get(entry.poolId);
      const price = state && clmmPrice(state);
      if (price) prices.set(poolKey(entry), price);
    }
  }
  for (const deployment of stateFamilies(config.chain, { v4: true, v3: true, algebra: true }).v4) {
    const manager = deployment.poolManager.toLowerCase() as Address;
    const v4 = pools.filter(({ family, sourceAddress }) => family === "v4" && sourceAddress === manager);
    if (v4.length === 0) continue;
    const { states } = await readV4Snapshot(pool, deployment, v4.map(({ poolId, tickSpacing }) => ({ poolId, tickSpacing: tickSpacing!, band: BAND })), at);
    for (const entry of v4) {
      const state = states.get(entry.poolId);
      const price = state && clmmPrice(state);
      if (price) prices.set(poolKey(entry), price);
    }
  }
  return { prices, unread: pools.length - prices.size };
}
