import type { Address } from "viem";
import { otherSide, type FamilyPool } from "@/tracker/whitelist/connector-links";
import type { EffectiveWhitelist } from "@/tracker/whitelist/manager";
import { poolKey, targetOf } from "./candidates";
import { rawPrice, twoSidedDepth, type PoolPrice } from "./depth";

export type Prices = ReadonlyMap<string, PoolPrice>;
/** USD per raw unit of each hub that has a price */
export type HubValues = ReadonlyMap<Address, number>;
/** A candidate's hub pools: their depth summed, and its USD price from the deepest of them. */
export type HubLink = { depthUsd: number; deepestUsd: number; usdPerRaw: number };
export type Route = { target: Address; connector: Address; targetLinkUsd: number; hubLinkUsd: number; depthUsd: number };

export function hubLinkDepths(hubLinks: readonly FamilyPool[], prices: Prices, whitelist: EffectiveWhitelist, values: HubValues): Map<Address, HubLink> {
  const links = new Map<Address, HubLink>();
  for (const pool of hubLinks) {
    const price = prices.get(poolKey(pool));
    const connector = otherSide(pool, whitelist, "hub")!;
    const hubSide = connector === pool.token0 ? 1 : 0;
    const value = values.get(hubSide === 1 ? pool.token1 : pool.token0);
    if (!price || value === undefined) continue;
    const depthUsd = Number(twoSidedDepth(price, hubSide)) * value;
    const usdPerRaw = (hubSide === 1 ? rawPrice(price) : 1 / rawPrice(price)) * value;
    const known = links.get(connector);
    const deepest = !known || depthUsd > known.deepestUsd;
    links.set(connector, {
      depthUsd: (known?.depthUsd ?? 0) + depthUsd,
      deepestUsd: deepest ? depthUsd : known.deepestUsd,
      usdPerRaw: deepest && Number.isFinite(usdPerRaw) ? usdPerRaw : known?.usdPerRaw ?? Number.NaN,
    });
  }
  return links;
}

/** Each target's depth toward the hubs through the pools the tracker follows today. */
export function directDepths(direct: readonly FamilyPool[], prices: Prices, whitelist: EffectiveWhitelist, values: HubValues): Map<Address, number> {
  const depths = new Map<Address, number>();
  for (const pool of direct) {
    const price = prices.get(poolKey(pool));
    const hub = otherSide(pool, whitelist, "target")!;
    const target = targetOf(pool, whitelist);
    const value = values.get(hub);
    if (!price || value === undefined) continue;
    depths.set(target, (depths.get(target) ?? 0) + Number(twoSidedDepth(price, hub === pool.token0 ? 0 : 1)) * value);
  }
  return depths;
}

/**
 * Each target and candidate's route: the shallower of the target's pools with the candidate,
 * valued at the candidate's price in its deepest hub pool, and the candidate's hub pools. The
 * shallower side bounds a price a scam pool makes up.
 */
export function routeDepths(targetLinks: readonly FamilyPool[], prices: Prices, whitelist: EffectiveWhitelist, hubLinks: ReadonlyMap<Address, HubLink>): Route[] {
  const links = new Map<string, { target: Address; connector: Address; usd: number }>();
  for (const pool of targetLinks) {
    const price = prices.get(poolKey(pool));
    const connector = otherSide(pool, whitelist, "target")!;
    const hubLink = hubLinks.get(connector);
    if (!price || !hubLink || !Number.isFinite(hubLink.usdPerRaw)) continue;
    const target = targetOf(pool, whitelist);
    const usd = Number(twoSidedDepth(price, connector === pool.token0 ? 0 : 1)) * hubLink.usdPerRaw;
    const key = `${target}:${connector}`;
    links.set(key, { target, connector, usd: (links.get(key)?.usd ?? 0) + usd });
  }
  return [...links.values()].map(({ target, connector, usd }) => {
    const hubLinkUsd = hubLinks.get(connector)!.depthUsd;
    return { target, connector, targetLinkUsd: usd, hubLinkUsd, depthUsd: Math.min(usd, hubLinkUsd) };
  });
}
