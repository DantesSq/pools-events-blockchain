import { describe, expect, it } from "bun:test";
import type { ChainConfig } from "@/chains/types";
import type { BlockHeader, HeadUpdate } from "../../logs/types";
import { HEAD_RETRY_MS, nextPollDelayMs, runsCycle, STILL_HEAD_STEP_MS } from "../poll-schedule";

const slots = { blockTimeMs: 12_000, pollIntervalMs: 12_000, headPollDelayMs: 4_000 };
const fixed: Pick<ChainConfig, "blockTimeMs" | "pollIntervalMs" | "headPollDelayMs"> = { blockTimeMs: 450, pollIntervalMs: 2_000 };
const head = (timestamp?: bigint): BlockHeader => ({ number: 100n, hash: "0x01", parentHash: "0x00", timestamp });
/** the head's slot began at 1,000 s; the next block is due at 1,000 + 12 + 4 s */
const at = (secondsAfterHead: number) => 1_000_000 + secondsAfterHead * 1_000;

describe("next head poll", () => {
  it("waits until the next block should be out", () => {
    expect(nextPollDelayMs(slots, head(1_000n), "moved", at(3))).toBe(13_000);
    expect(nextPollDelayMs(slots, head(1_000n), "still", at(10))).toBe(6_000);
  });

  it("polls at once for a head taken late, and every second while the next block is late", () => {
    expect(nextPollDelayMs(slots, head(1_000n), "moved", at(20))).toBe(0);
    expect(nextPollDelayMs(slots, head(1_000n), "still", at(17))).toBe(HEAD_RETRY_MS);
  });

  it("waits pollIntervalMs after a failed cycle, so an outage is not asked every second", () => {
    expect(nextPollDelayMs(slots, head(1_000n), "failed", at(20))).toBe(12_000);
  });

  it("waits pollIntervalMs on a chain without slots or a head without a timestamp", () => {
    expect(nextPollDelayMs(fixed, head(1_000n), "moved", at(1))).toBe(2_000);
    expect(nextPollDelayMs(slots, head(), "moved", at(1))).toBe(12_000);
    expect(nextPollDelayMs(slots, undefined, "still", at(1))).toBe(12_000);
  });

  it("counts from the cycle's start on a chain with head sockets, at once when it took longer, and from its end after a failure", () => {
    const sockets = { ...fixed, headSockets: [] };
    expect(nextPollDelayMs(sockets, head(1_000n), "moved", at(10) + 700, at(10))).toBe(1_300);
    expect(nextPollDelayMs(sockets, head(1_000n), "still", at(13), at(10))).toBe(0);
    expect(nextPollDelayMs(sockets, head(1_000n), "failed", at(10) + 700, at(10))).toBe(2_000);
    expect(nextPollDelayMs(fixed, head(1_000n), "moved", at(10) + 700, at(10))).toBe(2_000);
  });

  it("refuses a delay that is not a whole number of milliseconds", () => {
    expect(() => nextPollDelayMs({ ...slots, headPollDelayMs: -1 }, head(1_000n), "moved", at(1))).toThrow("Invalid head poll delay");
    expect(() => nextPollDelayMs({ ...slots, headPollDelayMs: 0.5 }, head(1_000n), "moved", at(1))).toThrow("Invalid head poll delay");
  });
});

describe("a head poll runs the cycle", () => {
  const current = head(1_000n);
  const next = { ...current, number: 101n };
  const still: HeadUpdate[] = [{ kind: "unchanged", head: current }, { kind: "behind", head: current, observed: current },
    { kind: "pending-confirmation", head: current, observed: current }];
  const notStill: HeadUpdate[] = [{ kind: "initialized", head: current }, { kind: "advanced", previous: current, head: next, range: { from: 101n, to: 101n } },
    { kind: "recovery-required", head: current, observed: next, reason: "no-common-ancestor" }];
  const lastCycleAt = at(4);

  it("on a chain with slots, for a head that stands still, only once the head records need refreshing", () => {
    for (const update of still) {
      expect(runsCycle(slots, update, lastCycleAt, lastCycleAt + STILL_HEAD_STEP_MS - 1)).toBe(false);
      expect(runsCycle(slots, update, lastCycleAt, lastCycleAt + STILL_HEAD_STEP_MS)).toBe(true);
    }
  });

  it("at once for a head that moved, and for a lost head chain the steps must stop on", () => {
    for (const update of notStill) expect(runsCycle(slots, update, lastCycleAt, lastCycleAt + 1)).toBe(true);
  });

  it("on every poll on a chain without slots", () => {
    for (const update of still) expect(runsCycle(fixed, update, lastCycleAt, lastCycleAt + 1)).toBe(true);
  });
});
