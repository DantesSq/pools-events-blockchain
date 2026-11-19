import type { NormalizedChain } from "@/types/chains";
import type { RegistryRecord } from "../discovery/types";

/**
 * One state stream = one log query. v2's `Sync` is read once for the whole chain (topic only,
 * every factory), so its stream is `"v2"`. A v4 stream is filtered by its PoolManager, so its
 * stream is that address. The checkpoint key is the same triple.
 */
export interface StreamScope {
  chain: NormalizedChain;
  family: RegistryRecord["family"];
  stream: string;
}

/**
 * What the stream itself knows about a tracked pool. `stale` is layered on top by the poller
 * when the whole stream is behind or in recovery — see `PoolStatus`.
 */
export type TrackedStatus = "synced" | "resyncing";

export type PoolStatus = TrackedStatus | "stale";
