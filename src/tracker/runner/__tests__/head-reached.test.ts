import { describe, expect, it } from "bun:test";
import type { BlockHeader } from "../../logs/types";
import type { V2StepResult } from "../../v2/workflow";
import { headReached } from "../head-reached";

const head: BlockHeader = { number: 100n, hash: "0x01", parentHash: "0x00" };
const processed = { kind: "processed", head, cursor: head, pages: 1, appliedLogs: 0, removedBlocks: 0n, resyncing: 0 } as const;
const pairs = { admitted: 0, resynced: 0, evicted: 0, failed: [], eligible: 0 };

describe("the head a stream is published at", () => {
  it("is the one its step read up to", () => {
    expect(headReached({ kind: "polled", poll: processed, pairs })).toBe(head);
  });

  it("is none while the stream is filling, waiting, or fresh from a snapshot or a checkpoint", () => {
    const steps: V2StepResult[] = [
      { kind: "polled", poll: processed, pairs, filling: true },
      { kind: "polled", poll: { kind: "waiting", reason: "behind", head, cursor: head } },
      { kind: "snapshotted", reason: "start", cursor: head, pairs, checkpoint: head },
      { kind: "restored", reason: "start", cursor: head },
    ];
    expect(steps.map(headReached)).toEqual([undefined, undefined, undefined, undefined]);
  });
});
