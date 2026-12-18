import type { ChainConfig } from "@/chains/types";
import { HEAD_TTL_MS } from "@/redis/contract";
import type { BlockHeader, HeadUpdate } from "../logs/types";

/** How soon a head poll is repeated while the next block is late or its slot was missed. */
export const HEAD_RETRY_MS = 1_000;

/**
 * On a chain with slots, a head that stands still is stepped again this long after the last cycle:
 * often enough to refresh the Redis head records before they expire, and longer than a late block
 * keeps the runner asking (D51).
 */
export const STILL_HEAD_STEP_MS = HEAD_TTL_MS / 2;

/** `moved`: the cycle took a new head; `still`: it did not, or the head moved while being verified. */
export type CycleOutcome = "moved" | "still" | "failed";

/**
 * How long the runner waits before its next head poll. With `headPollDelayMs` the poll is due when
 * the block after `head` should be out: its slot starts `blockTimeMs` after `head`'s timestamp,
 * and the delay lets it reach the endpoints. Without it, or without a timestamp, every
 * `pollIntervalMs`. With `headSockets` cycles start `pollIntervalMs` apart, however long one took:
 * counted from its end, each would add its own length to the age of the next blocks. A failed cycle
 * waits `pollIntervalMs` either way, so an outage is not asked every second.
 */
export function nextPollDelayMs(
  config: Pick<ChainConfig, "blockTimeMs" | "pollIntervalMs" | "headPollDelayMs" | "headSockets">,
  head: BlockHeader | undefined,
  outcome: CycleOutcome,
  now: number,
  startedAt = now,
): number {
  const { blockTimeMs, pollIntervalMs, headPollDelayMs } = config;
  if (config.headSockets && outcome !== "failed") return Math.max(startedAt + pollIntervalMs - now, 0);
  if (headPollDelayMs === undefined || head?.timestamp === undefined || outcome === "failed") return pollIntervalMs;
  if (!Number.isSafeInteger(headPollDelayMs) || headPollDelayMs < 0) throw new Error("Invalid head poll delay");
  const due = Number(head.timestamp) * 1000 + blockTimeMs + headPollDelayMs;
  if (due > now) return due - now;
  // a head taken late is followed at once; a poll that found none waits for the late block
  return outcome === "moved" ? 0 : HEAD_RETRY_MS;
}

/**
 * Whether a head poll runs the cycle. On a chain with slots the polls repeated while a block is
 * late must not repeat the cycle, whose steps re-select their pools even when no block came: a
 * head that stands still runs it once per `STILL_HEAD_STEP_MS`. Other chains run it on every poll.
 */
export function runsCycle(config: Pick<ChainConfig, "headPollDelayMs">, update: HeadUpdate, lastCycleAt: number, now: number): boolean {
  if (config.headPollDelayMs === undefined || !standsStill(update)) return true;
  return now - lastCycleAt >= STILL_HEAD_STEP_MS;
}

/** The steps only wait on these; `recovery-required` is not one, as the steps must see it to stop the run. */
function standsStill(update: HeadUpdate): boolean {
  return update.kind === "unchanged" || update.kind === "behind" || update.kind === "pending-confirmation";
}
