import type { BlockRef } from "../../discovery/types";
import type { TrackerDb } from "../../db/open";
import { writeCheckpoint, type CheckpointWriteTimes } from "../../db/repositories/checkpoints";
import type { StateStream } from "../stream";
import type { StreamScope } from "../types";

/** A save holds the process from its first line to its last: nothing is read or published meanwhile. */
const SLOW_SAVE_MS = 100;

type SaveTimes = CheckpointWriteTimes & { heldMs: number; copyMs: number; encodeMs: number };

/** Encode a detached snapshot before opening the write transaction; an encoder failure saves nothing. */
export function saveCheckpoint<State extends object, Event>(options: {
  db: TrackerDb;
  stream: StateStream<State, Event>;
  encodeState: (state: State) => string;
  log?: Pick<Console, "info">;
  slowMs?: number;
}) {
  const began = performance.now();
  const snapshot = options.stream.snapshot();
  const copied = performance.now();
  // Each family owns its JSON schema, including bigint decimal strings and tick-map entries.
  const states = new Map([...snapshot.states].map(([poolId, state]) => [poolId, options.encodeState(state)] as const));
  const encoded = performance.now();
  const written = writeCheckpoint(options.db, { scope: snapshot.scope, cursor: snapshot.cursor, states, statuses: snapshot.statuses });
  const heldMs = performance.now() - began;
  if (heldMs >= (options.slowMs ?? SLOW_SAVE_MS)) {
    const times = { heldMs, copyMs: copied - began, encodeMs: encoded - copied, ...written };
    (options.log ?? console).info(slowSaveLine(snapshot.scope, snapshot.cursor, [...states.values()], times));
  }
  return snapshot.cursor;
}

function slowSaveLine(scope: StreamScope, cursor: Readonly<BlockRef>, states: readonly string[], times: SaveTimes): string {
  const stream = scope.stream === scope.family ? scope.family : `${scope.family}:${scope.stream}`;
  const stateKb = Math.round(states.reduce((sum, state) => sum + state.length, 0) / 1000);
  const [held, copy, encode, rows, prune, commit] =
    [times.heldMs, times.copyMs, times.encodeMs, times.rowsMs, times.pruneMs, times.commitMs].map(Math.round);
  return `[checkpoint] ${scope.chain} ${stream} block ${cursor.number}: ${states.length} pools, ${stateKb} kB of state, ` +
    `held the process ${held} ms (copy ${copy}, encode ${encode}, rows ${rows}, prune ${prune}, commit ${commit})`;
}
