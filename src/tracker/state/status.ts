import type { BlockRef } from "../discovery/types";
import { copyBlockRef } from "./undo-journal";

export type StateStaleReason =
  | "initializing"
  | "checking-head"
  | "catching-up"
  | "reorg"
  | "behind"
  | "pending-confirmation"
  | "head-behind-cursor"
  | "head-moved"
  | "admit-pending"
  | "error"
  | "recovery-required"
  | "snapshot-required";

export type StateStatus = Readonly<
  | { stale: true; reason: StateStaleReason }
  | { stale: false; head: Readonly<BlockRef> }
>;

/** Freshness is relative to a verified head; heartbeat expiry is a separate consumer policy. */
export class StreamFreshness {
  private current: StateStatus = Object.freeze({ stale: true, reason: "initializing" });

  read(): StateStatus {
    return this.current;
  }

  markStale(reason: StateStaleReason): void {
    this.current = Object.freeze({ stale: true, reason });
  }

  markFresh(cursor: BlockRef, head: BlockRef): void {
    const verified = copyBlockRef(head);
    if (cursor.number !== verified.number || cursor.hash.toLowerCase() !== verified.hash) {
      throw new Error("State cursor must match the verified head before becoming fresh");
    }
    this.current = Object.freeze({ stale: false, head: verified });
  }
}
