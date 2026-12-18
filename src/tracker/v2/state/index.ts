import type { NormalizedChain } from "@/types/chains";
import type { BlockRef } from "../../discovery/types";
import { StateStream } from "../../state/stream";
import type { StreamScope, TrackedStatus } from "../../state/types";
import type { PoolId } from "../../state/undo-journal";
import { applySync } from "./apply-sync";
import { decodeSyncLog } from "./decode-sync-log";
import { v2SyncEvents } from "./sync-events";
import type { V2SyncEvent, V2TrackedState } from "./types";

export { applySync } from "./apply-sync";
export { decodeV2State, encodeV2State } from "./codec";
export { decodeSyncLog } from "./decode-sync-log";
export { createV2Poller, type V2Poller } from "./poller";
export { v2SyncEvents } from "./sync-events";
export type { V2SyncEvent, V2TrackedState } from "./types";

/** one `Sync` stream per chain, read by topic across every pair; its stream id is the family */
export const v2StreamScope = (chain: NormalizedChain): StreamScope => ({ chain, family: "v2", stream: "v2" });

export type V2Stream = StateStream<V2TrackedState, V2SyncEvent>;

export function createV2Stream(options: {
  chain: NormalizedChain;
  reorgDepth: number;
  initial: { cursor: BlockRef; states: ReadonlyMap<PoolId, V2TrackedState>; statuses?: ReadonlyMap<PoolId, TrackedStatus> };
}): V2Stream {
  const events = v2SyncEvents(options.chain);
  return new StateStream({
    scope: v2StreamScope(options.chain),
    reorgDepth: options.reorgDepth,
    initial: options.initial,
    decodeLog: (log) => decodeSyncLog(log, events),
    applyEvent: applySync,
    // a chain-wide topic query: a pair the stream does not hold is dropped before its Sync is decoded
    poolIdOf: (log) => log.address,
  });
}
