import type { Address } from "viem";
import type { V4PoolEvent } from "@/pools/v4/core/events";
import type { NormalizedChain } from "@/types/chains";
import type { BlockRef } from "../../discovery/types";
import { StateStream } from "../../state/stream";
import type { StreamScope, TrackedStatus } from "../../state/types";
import type { PoolId } from "../../state/undo-journal";
import { applyV4Event } from "./apply-event";
import { decodeV4Log } from "./decode-log";
import type { V4TrackedState } from "./types";

export { applyV4Event } from "./apply-event";
export { decodeV4State, encodeV4State } from "./codec";
export { decodeV4Log } from "./decode-log";
export { createV4Poller, v4GapAction, V4_REPLAY_LIMIT_BLOCKS, type V4Poller } from "./poller";
export type { V4TrackedState } from "./types";

/** one stream per PoolManager: its address filters the log query, and pool ids are unique only inside it */
export function v4StreamScope(chain: NormalizedChain, poolManager: Address): StreamScope {
  return { chain, family: "v4", stream: poolManager };
}

export type V4Stream = StateStream<V4TrackedState, V4PoolEvent>;

export function createV4Stream(options: {
  chain: NormalizedChain;
  poolManager: Address;
  reorgDepth: number;
  initial: { cursor: BlockRef; states: ReadonlyMap<PoolId, V4TrackedState>; statuses?: ReadonlyMap<PoolId, TrackedStatus> };
}): V4Stream {
  const { poolManager } = options;
  return new StateStream({
    scope: v4StreamScope(options.chain, poolManager),
    reorgDepth: options.reorgDepth,
    initial: options.initial,
    decodeLog: (log) => decodeV4Log(log, poolManager),
    applyEvent: applyV4Event,
  });
}
