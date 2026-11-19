import type { BlockRef } from "../../discovery/types";
import type { BlockInterval } from "../../logs/intervals";
import type { LogPage } from "../../logs/types";
import type { StreamScope, TrackedStatus } from "../types";
import type { PoolId, UndoJournal } from "../undo-journal";

export type StateLog = Readonly<LogPage["logs"][number]>;

export type StreamSnapshot<State> = {
  scope: Readonly<StreamScope>;
  cursor: Readonly<BlockRef>;
  states: ReadonlyMap<PoolId, State>;
  statuses: ReadonlyMap<PoolId, TrackedStatus>;
};

/** Everything the stream holds; replaced as a whole by each successful mutation, never edited in place. */
export type StreamState<State> = Readonly<{
  cursor: Readonly<BlockRef>;
  states: ReadonlyMap<PoolId, State>;
  statuses: ReadonlyMap<PoolId, TrackedStatus>;
  journal: UndoJournal<State>;
  lastPage: BlockInterval | undefined;
}>;

/** What every stream operation needs: the fixed parts, plus the current state it may replace. */
export type StreamCore<State, Event> = {
  readonly scope: Readonly<StreamScope>;
  readonly decodeLog: (log: StateLog) => { poolId: PoolId; event: Event } | null;
  readonly applyEvent: (draft: State, event: Event, log: StateLog) => State;
  readonly poolIdOf?: (log: StateLog) => PoolId;
  current: StreamState<State>;
};
