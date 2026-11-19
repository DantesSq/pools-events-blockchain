import { toHex, zeroAddress, type Address } from "viem";
import { classifyHooks, hookFlags } from "@/pools/v4/core/hooks";
import { deriveV4PoolId } from "@/pools/v4/core/pool-id";
import type { RegistryRecord } from "../../../discovery/types";
import { Q96, type FakePool } from "./state-view";

export const MANAGER = toHex(0xabcd4444, { size: 20 });

/** A v4 registry row: under MANAGER, without hooks, fee 0.3% and spacing 60 unless `key` says otherwise. */
export function v4Pool(a: Address, b: Address, key: { fee?: number; tickSpacing?: number; hooks?: Address; manager?: Address } = {}): RegistryRecord {
  const [token0, token1] = a < b ? [a, b] : [b, a];
  const { fee = 3000, tickSpacing = 60, hooks = zeroAddress, manager = MANAGER } = key;
  const flags = hookFlags(hooks);
  return {
    chain: "ETH", family: "v4", protocol: "uniswap", sourceAddress: manager,
    poolId: deriveV4PoolId({ currency0: token0, currency1: token1, fee, tickSpacing, hooks }),
    token0, token1, fee, tickSpacing, hooks, hookFlags: flags, isDynamicFee: false, hookClass: classifyHooks(flags, false),
    createdBlock: 1n, source: "logs",
  };
}

/** What StateView holds for a pool that was initialized at price 1 and has no liquidity. */
export function emptyPool(record: RegistryRecord): FakePool {
  return { tickSpacing: record.tickSpacing!, slot0: [Q96, 0, 0, record.fee!], liquidity: 0n, ticks: new Map() };
}
