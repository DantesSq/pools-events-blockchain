import { zeroAddress, type Address } from "viem";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import type { ScanRow } from "../db/repositories/scan-file";
import { assertNever, normalizeAddress } from "./creation-logs/shared";
import { uniV2PairRecord } from "./creation-logs/v2";
import { registeredV3Venue, v3PoolRecord } from "./creation-logs/v3";
import { v4PoolRecord } from "./creation-logs/v4";
import { algebraPoolRecord, registeredAlgebraVenue } from "./creation-logs/algebra";
import { checkedPoolKey } from "./creation-logs/v4/initialize";
import type { DiscoveryDeployment } from "./targets";
import type { RegistryRecord } from "./types";

/** The scan stores v4's uint24 fee as a signed 24-bit number, so the dynamic-fee flag `0x800000` reads −8,388,608 there. */
const UINT24_SPAN = 2 ** 24;

/**
 * One row of a scan file as the registry record a creation log of the same pool gives. The row
 * passes the checks a log does (CREATE2 for v2 and v3, the tier's spacing, the pool id of the key
 * for v4), so the scan's word is taken only for the block the pool was created in.
 */
export function scanRowRecord(deployment: DiscoveryDeployment, row: ScanRow): RegistryRecord {
  const { target } = deployment;
  if (row.family !== target.family || row.factory !== target.sourceAddress) throw new Error("Scan row belongs to another deployment");
  const { family } = target;
  switch (family) {
    case "v2": {
      const venue = resolveV2Venue(target.protocol, target.chain);
      // a Solidly pool's address depends on `stable`, which the scan's rows do not carry
      if (venue.protocol.flavor === "solidly") throw new Error("Scan rows describe UniV2 pairs only");
      const { token0, token1, pool } = scanPair(row);
      return uniV2PairRecord(deployment, venue, { token0, token1, pair: pool }, row.block);
    }
    case "v3": {
      const venue = registeredV3Venue(deployment);
      const { fee, tickSpacing } = row;
      if (venue.protocol.poolKeyKind !== "fee" || typeof fee !== "number" || typeof tickSpacing !== "number") {
        throw new Error("Scan row has no fee tier and tick spacing for this v3 protocol");
      }
      return v3PoolRecord(deployment, venue, { ...scanPair(row), poolKey: fee, tickSpacing }, row.block);
    }
    case "v4": {
      const fee = typeof row.fee === "number" && row.fee < 0 ? row.fee + UINT24_SPAN : row.fee;
      return v4PoolRecord(deployment, checkedPoolKey({ currency0: row.token0, currency1: row.token1, fee,
        tickSpacing: row.tickSpacing, hooks: row.hooks, id: row.pool }), row.block);
    }
    case "algebra": {
      const venue = registeredAlgebraVenue(deployment);
      return algebraPoolRecord(deployment, venue, scanPair(row), row.block);
    }
    default: return assertNever(family);
  }
}

/** What a v2 or v3 creation event's decoder requires of its log: real addresses, tokens in order, no zero token or pool. */
function scanPair(row: ScanRow): { token0: Address; token1: Address; pool: Address } {
  const token0 = normalizeAddress(row.token0);
  const token1 = normalizeAddress(row.token1);
  const pool = normalizeAddress(row.pool);
  if (token0 === zeroAddress || token0 >= token1 || pool === zeroAddress) throw new Error("Invalid scan row fields");
  return { token0, token1, pool };
}
