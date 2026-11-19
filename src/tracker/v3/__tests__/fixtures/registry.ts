import type { Address } from "viem";
import { resolveV3Venue } from "@/pools/v3/protocols/registry";
import type { RegistryRecord } from "../../../discovery/types";
import { Q96, type FakePool } from "./pool-contracts";

const venue = resolveV3Venue("uniswap", "ETH");
export const FACTORY = venue.deployment.factory.toLowerCase() as Address;

/** A Uniswap v3 registry row on ETH, at its CREATE2 address: fee 0.3% and spacing 60 unless `key` says otherwise. */
export function v3Pool(a: Address, b: Address, key: { fee?: number; tickSpacing?: number; factory?: Address; poolId?: Address } = {}): RegistryRecord {
  const [token0, token1] = a < b ? [a, b] : [b, a];
  const { fee = 3000, tickSpacing = 60, factory = FACTORY } = key;
  const poolId = key.poolId ?? venue.protocol.poolAddress(venue.deployment, token0, token1, fee).toLowerCase() as Address;
  return {
    chain: "ETH", family: "v3", protocol: "uniswap", sourceAddress: factory, poolId, token0, token1, fee, tickSpacing,
    hooks: null, hookFlags: null, isDynamicFee: null, hookClass: null, createdBlock: 1n, source: "logs",
  };
}

/** What a pool holds that was initialized at price 1 and has no liquidity. */
export function emptyPool(record: RegistryRecord): FakePool {
  return { tickSpacing: record.tickSpacing!, slot0: [Q96, 0], liquidity: 0n, ticks: new Map() };
}
