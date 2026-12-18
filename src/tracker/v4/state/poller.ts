import type { Address } from "viem";
import { POOL_STATE_EVENTS, type V4PoolEvent } from "@/pools/v4/core/events";
import { StatePoller, type GapAction, type StateGap, type StatePollerOptions } from "../../state/poll";
import type { V4TrackedState } from "./types";

export type V4Poller = StatePoller<V4TrackedState, V4PoolEvent>;

/**
 * A longer gap is read again as a snapshot. Replay reads every log of the PoolManager, tracked pool
 * or not, but only the last 64 blocks one page each; the older ones come in range pages of thousands
 * of blocks. Measured on 2026-12-02 (`gap-replay.live.test.ts`): 3,000 blocks in 103 s and about 105
 * requests, where a snapshot of the CEX list's pools takes about 13 minutes and 2,500. 10,000 blocks
 * failed on every logs endpoint in that run, so the limit is what was seen to work: about 10 hours.
 */
export const V4_REPLAY_LIMIT_BLOCKS = 3_000n;

export function v4GapAction(gap: StateGap, replayLimit = V4_REPLAY_LIMIT_BLOCKS): GapAction {
  return gap.range.to - gap.range.from + 1n > replayLimit ? "resnapshot" : "replay";
}

type V4PollerOptions = Omit<StatePollerOptions<V4TrackedState, V4PoolEvent>, "request" | "onGap"> & { replayLimitBlocks?: number };

/** The state logs of the stream's PoolManager: one query answers for every pool inside it. */
export function createV4Poller({ replayLimitBlocks, ...options }: V4PollerOptions): V4Poller {
  const poolManager = options.stream.scope.stream as Address;
  const replayLimit = replayLimitBlocks === undefined ? undefined : BigInt(replayLimitBlocks);
  return new StatePoller({
    ...options,
    request: { streamId: `state:v4:${poolManager}`, shape: "address", address: poolManager, events: POOL_STATE_EVENTS },
    onGap: (gap) => v4GapAction(gap, replayLimit),
  });
}
