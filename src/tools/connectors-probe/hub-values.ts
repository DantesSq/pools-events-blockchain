import type { Address } from "viem";
import type { FamilyPool } from "@/tracker/whitelist/connector-links";
import type { EffectiveWhitelist } from "@/tracker/whitelist/manager";
import { poolKey } from "./candidates";
import { rawPrice, twoSidedDepth } from "./depth";
import type { Prices } from "./routes";

/** both the wrapped native token and the native currency it stands for */
const NATIVE_DECIMALS = 18;

/**
 * USD per raw unit of each hub: a stablecoin is a dollar; the wrapped native currency, and the
 * native one that stands for it in v4, take the price of their deepest pool with a stablecoin hub.
 * Any other hub has no value, and its pools are not counted.
 */
export function hubValues(
  whitelist: EffectiveWhitelist,
  decimals: ReadonlyMap<Address, number>,
  wrappedNative: Address,
  nativePools: readonly FamilyPool[],
  prices: Prices,
): { values: Map<Address, number>; nativeUsd: number | undefined } {
  const values = new Map<Address, number>();
  for (const { address, role, stablecoin } of whitelist.tokens.values()) {
    const units = decimals.get(address);
    if (role === "hub" && stablecoin && units !== undefined) values.set(address, 10 ** -units);
  }
  let deepest = 0;
  let nativePerRaw: number | undefined;
  for (const pool of nativePools) {
    const price = prices.get(poolKey(pool));
    const stableSide = values.has(pool.token1) ? 1 : 0;
    const stableValue = values.get(stableSide === 1 ? pool.token1 : pool.token0);
    if (!price || stableValue === undefined) continue;
    const depth = Number(twoSidedDepth(price, stableSide)) * stableValue;
    if (depth <= deepest) continue;
    deepest = depth;
    nativePerRaw = (stableSide === 1 ? rawPrice(price) : 1 / rawPrice(price)) * stableValue;
  }
  if (nativePerRaw === undefined) return { values, nativeUsd: undefined };
  for (const { address, aliasOf } of whitelist.tokens.values()) {
    if (address === wrappedNative || aliasOf === wrappedNative) values.set(address, nativePerRaw);
  }
  return { values, nativeUsd: nativePerRaw * 10 ** NATIVE_DECIMALS };
}
