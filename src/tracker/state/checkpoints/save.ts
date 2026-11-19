import type { TrackerDb } from "../../db/open";
import { writeCheckpoint } from "../../db/repositories/checkpoints";
import type { StateStream } from "../stream";

/** Encode a detached snapshot before opening the write transaction; an encoder failure saves nothing. */
export function saveCheckpoint<State extends object, Event>(options: {
  db: TrackerDb;
  stream: StateStream<State, Event>;
  encodeState: (state: State) => string;
}) {
  const snapshot = options.stream.snapshot();
  // Each family owns its JSON schema, including bigint decimal strings and tick-map entries.
  const states = new Map([...snapshot.states].map(([poolId, state]) => [poolId, options.encodeState(state)] as const));
  writeCheckpoint(options.db, { scope: snapshot.scope, cursor: snapshot.cursor, states, statuses: snapshot.statuses });
  return snapshot.cursor;
}
