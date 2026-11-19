import { encodeAbiParameters, encodeEventTopics, toHex, type Address } from "viem";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { NATIVE_CURRENCY } from "@/pools/v4/core/abi";
import { migrate } from "../../../db/migrate";
import { openTrackerDb, type TrackerDb } from "../../../db/open";
import { upsertPools } from "../../../db/repositories/pools";
import type { RegistryRecord } from "../../../discovery/types";
import type { BlockHeader } from "../../../logs/types";
import type { StateLog } from "../../../state/stream";
import { log } from "../../../state/__tests__/fixtures/chain";
import type { EffectiveToken, EffectiveWhitelist } from "../../../whitelist/manager";

export const token = (n: number): Address => toHex(0xa0 + n, { size: 20 });
export const [WETH, USDC, TGT, DAI, SCAM] = [token(1), token(2), token(3), token(4), token(5)];
export const FACTORY = toHex(0xfac, { size: 20 });

export function record(a: Address, b: Address): RegistryRecord {
  const [token0, token1] = a < b ? [a, b] : [b, a];
  return { chain: "ETH", family: "v2", protocol: "uniswap", sourceAddress: FACTORY, poolId: toHex(BigInt(token0) * 256n + BigInt(token1) % 256n, { size: 20 }),
    token0, token1, fee: null, tickSpacing: null, hooks: null, hookFlags: null, isDynamicFee: null, hookClass: null, createdBlock: 1n, source: "logs" };
}

/** SCAM is always denied, and address(0) follows WETH the way the whitelist manager adds it */
export function whitelist(entries: [Address, EffectiveToken["role"]][]): EffectiveWhitelist {
  const tokens = new Map<Address, EffectiveToken>(entries.map(([address, role]) => [address, { address, role, sources: ["manual"] }]));
  tokens.set(NATIVE_CURRENCY, { address: NATIVE_CURRENCY, role: "hub", sources: ["manual"], aliasOf: WETH });
  return { tokens, denied: new Set([SCAM]) };
}

export function registryDb(records: readonly RegistryRecord[]): TrackerDb {
  const db = openTrackerDb(":memory:");
  migrate(db);
  upsertPools(db, records);
  return db;
}

export function syncLog(header: BlockHeader, address: Address, reserve0: bigint, reserve1: bigint, logIndex = 0): StateLog {
  return {
    ...log(header), address, logIndex,
    topics: encodeEventTopics({ abi: [UNIV2_SYNC_EVENT], eventName: "Sync" }) as StateLog["topics"],
    data: encodeAbiParameters([{ type: "uint112" }, { type: "uint112" }], [reserve0, reserve1]),
  };
}
