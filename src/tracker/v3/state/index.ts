import type { NormalizedChain } from "@/types/chains";
import type { BlockRef } from "../../discovery/types";
import { StateStream } from "../../state/stream";
import type { StreamScope, TrackedStatus } from "../../state/types";
import type { PoolId } from "../../state/undo-journal";
import { applyV3Event } from "./apply-event";
import { decodeV3Log, v3StateEvents } from "./decode-log";
import type { V3PoolEvent, V3TrackedState } from "./types";

export { applyV3Event } from "./apply-event";
export { decodeV3State, encodeV3State } from "./codec";
export { decodeV3Log, v3StateEvents, type V3EventDecoder, type V3StateEvents } from "./decode-log";
export { createV3Poller, type V3Poller } from "./poller";
export type { V3PoolEvent, V3TrackedState } from "./types";

/** one stream per chain, read by topic across every v3 fork; pool ids are addresses, unique chain-wide */
export const v3StreamScope = (chain: NormalizedChain): StreamScope => ({ chain, family: "v3", stream: "v3" });

export type V3Stream = StateStream<V3TrackedState, V3PoolEvent>;

export function createV3Stream(options: {
  chain: NormalizedChain;
  reorgDepth: number;
  initial: { cursor: BlockRef; states: ReadonlyMap<PoolId, V3TrackedState>; statuses?: ReadonlyMap<PoolId, TrackedStatus> };
}): V3Stream {
  const { decoders } = v3StateEvents(options.chain);
  return new StateStream({
    scope: v3StreamScope(options.chain),
    reorgDepth: options.reorgDepth,
    initial: options.initial,
    decodeLog: (log) => decodeV3Log(log, decoders),
    applyEvent: applyV3Event,
    // a chain-wide topic query: a pool the stream does not hold is dropped before its log is decoded
    poolIdOf: (log) => log.address,
  });
}
