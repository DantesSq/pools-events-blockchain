import { isAddress, isHex } from "viem";
import type { RegistryRecord } from "../discovery/types";
import type { StreamScope, TrackedStatus } from "./types";

type PoolId = RegistryRecord["poolId"];

/** The one place that says how a stream is named and how its pool ids look; DB and stream agree by construction. */
export function normalizeStreamScope(scope: StreamScope): Readonly<StreamScope> {
  if (!["v2", "v3", "v4", "algebra"].includes(scope.family) || typeof scope.stream !== "string" || !scope.stream.trim()) {
    throw new Error("Invalid state stream scope");
  }
  // a v4 stream is its PoolManager; v2's chain-wide Sync stream is simply "v2"
  const stream = isAddress(scope.stream, { strict: false }) ? scope.stream.toLowerCase() : scope.stream;
  return Object.freeze({ chain: scope.chain, family: scope.family, stream });
}

/** v4 pools are 32-byte ids inside their manager; v2 and v3 pools are contract addresses. */
export function normalizePoolId(scope: StreamScope, poolId: PoolId): PoolId {
  const valid = scope.family === "v4"
    ? isHex(poolId, { strict: true }) && poolId.length === 66
    : isAddress(poolId, { strict: false });
  if (!valid) throw new Error("Invalid pool ID for state stream family");
  return poolId.toLowerCase() as PoolId;
}

export function isTrackedStatus(value: unknown): value is TrackedStatus {
  return value === "synced" || value === "resyncing";
}
