import type { BlockRef } from "../../discovery/types";
import type { BlockHeader, LogPage } from "../../logs/types";
import { isTrackedStatus, normalizePoolId, normalizeStreamScope } from "../scope";
import type { StreamScope, TrackedStatus } from "../types";
import { createUndoJournal, type PoolId } from "../undo-journal";
import { applyPage } from "./apply-page";
import { admit, evict, markResyncing } from "./membership";
import { rollback } from "./rollback";
import type { StateLog, StreamCore, StreamSnapshot } from "./types";

export type { StateLog, StreamSnapshot } from "./types";

export type StateStreamOptions<State, Event> = {
  scope: StreamScope;
  reorgDepth: number;
  initial: { cursor: BlockRef; states: ReadonlyMap<PoolId, State>; statuses?: ReadonlyMap<PoolId, TrackedStatus> };
  decodeLog: (log: StateLog) => { poolId: PoolId; event: Event } | null;
  applyEvent: (draft: State, event: Event, log: StateLog) => State;
  /**
   * The pool, without decoding, where the log alone says it (v2, v3: the emitter). A log of a pool
   * the stream does not hold is then dropped undecoded, so in a query by topic a stranger's
   * malformed log cannot fail the page. Left out (v4: the pool is inside the event), every log is decoded.
   */
  poolIdOf?: (log: StateLog) => PoolId;
};

/**
 * Own one log query's tracked pools and publish each page together with its processing cursor.
 * Callbacks are synchronous; their side effects must stay inside the supplied draft state.
 * This cursor is memory-only: recovery starts from the state and block of a restored checkpoint.
 *
 * Membership changes while running: `admit` inserts or replaces pools from a snapshot pinned to
 * the cursor block, `evict` removes them, `markResyncing` flags state we no longer trust. A
 * rollback below a pool's admit block marks it `resyncing` — its snapshot was pinned to a block
 * that is gone. Logs are applied to resyncing pools too (a v2 `Sync` makes them right again);
 * only the family workflow decides when such a pool is `synced` again.
 */
export class StateStream<State extends object, Event> {
  readonly scope: Readonly<StreamScope>;
  private readonly core: StreamCore<State, Event>;
  private mutating = false;

  constructor(options: StateStreamOptions<State, Event>) {
    const scope = normalizeStreamScope(options.scope);
    const states = new Map<PoolId, State>();
    const statuses = new Map<PoolId, TrackedStatus>();
    for (const [poolId, state] of options.initial.states) {
      const id = normalizePoolId(scope, poolId);
      if (states.has(id)) throw new Error("Initial state contains the same pool more than once");
      states.set(id, structuredClone(state));
      statuses.set(id, "synced");
    }
    for (const [poolId, status] of options.initial.statuses ?? []) {
      const id = normalizePoolId(scope, poolId);
      if (!states.has(id)) throw new Error("Initial status refers to a pool without state");
      if (!isTrackedStatus(status)) throw new Error("Invalid initial pool status");
      statuses.set(id, status);
    }
    const journal = createUndoJournal<State>(options.initial.cursor, options.reorgDepth);
    this.scope = scope;
    this.core = {
      scope, decodeLog: options.decodeLog, applyEvent: options.applyEvent, poolIdOf: options.poolIdOf,
      current: { cursor: journal.tip, states, statuses, journal, lastPage: undefined },
    };
  }

  cursor(): Readonly<BlockRef> {
    return this.core.current.cursor;
  }

  has(poolId: PoolId): boolean {
    return this.core.current.states.has(normalizePoolId(this.scope, poolId));
  }

  getState(poolId: PoolId): State | undefined {
    const state = this.core.current.states.get(normalizePoolId(this.scope, poolId));
    return state === undefined ? undefined : structuredClone(state);
  }

  getStatus(poolId: PoolId): TrackedStatus | undefined {
    return this.core.current.statuses.get(normalizePoolId(this.scope, poolId));
  }

  statuses(): ReadonlyMap<PoolId, TrackedStatus> {
    return new Map(this.core.current.statuses);
  }

  /**
   * The held states themselves, for a reader that copies nothing and edits nothing. A state is
   * replaced when it changes and never edited, so the same object means an unchanged pool.
   */
  states(): ReadonlyMap<PoolId, Readonly<State>> {
    return this.core.current.states;
  }

  snapshot(): StreamSnapshot<State> {
    const { cursor, states, statuses } = this.core.current;
    return structuredClone({ scope: this.scope, cursor, states, statuses });
  }

  applyPage(page: LogPage, end: BlockRef, headers: readonly BlockHeader[] = []) {
    return this.mutate(() => applyPage(this.core, page, end, headers));
  }

  rollback(ancestor: BlockRef) {
    return this.mutate(() => rollback(this.core, ancestor));
  }

  admit(entries: Iterable<readonly [PoolId, State]>, at: BlockRef) {
    return this.mutate(() => admit(this.core, entries, at));
  }

  evict(poolIds: Iterable<PoolId>) {
    return this.mutate(() => evict(this.core, poolIds));
  }

  markResyncing(poolIds: Iterable<PoolId>) {
    return this.mutate(() => markResyncing(this.core, poolIds));
  }

  private mutate<T>(work: () => T): T {
    if (this.mutating) throw new Error("State stream mutation must not be reentrant");
    this.mutating = true;
    try {
      return work();
    } finally {
      this.mutating = false;
    }
  }
}
