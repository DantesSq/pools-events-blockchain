import type { NormalizedChain } from "@/types/chains";
import type { BlockRef } from "../../discovery/types";
import { StateStream } from "../../state/stream";
import type { StreamScope, TrackedStatus } from "../../state/types";
import type { PoolId } from "../../state/undo-journal";
import { applyAlgebraEvent } from "./apply-event";
import { algebraStateEvents, decodeAlgebraLog } from "./decode-log";
import type { AlgebraPoolEvent, AlgebraTrackedState } from "./types";

export { applyAlgebraEvent } from "./apply-event";
export { decodeAlgebraState, encodeAlgebraState } from "./codec";
export { algebraStateEvents, decodeAlgebraLog, type AlgebraEventDecoder, type AlgebraStateEvents } from "./decode-log";
export { createAlgebraPoller, type AlgebraPoller } from "./poller";
export type { AlgebraPoolEvent, AlgebraTrackedState } from "./types";

/** One stream per chain across Algebra 1.9 and Integral forks; pool ids are contract addresses. */
export const algebraStreamScope = (chain: NormalizedChain): StreamScope => ({
  chain,
  family: "algebra",
  stream: "algebra",
});

export type AlgebraStream = StateStream<AlgebraTrackedState, AlgebraPoolEvent>;

export function createAlgebraStream(options: {
  chain: NormalizedChain;
  reorgDepth: number;
  initial: { cursor: BlockRef; states: ReadonlyMap<PoolId, AlgebraTrackedState>; statuses?: ReadonlyMap<PoolId, TrackedStatus> };
}): AlgebraStream {
  const { decoders } = algebraStateEvents(options.chain);
  return new StateStream({
    scope: algebraStreamScope(options.chain),
    reorgDepth: options.reorgDepth,
    initial: options.initial,
    decodeLog: (log) => decodeAlgebraLog(log, decoders),
    applyEvent: applyAlgebraEvent,
    poolIdOf: (log) => log.address,
  });
}
