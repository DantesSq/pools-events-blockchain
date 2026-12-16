import type { Attempt, LogAttempt, SlotRecord } from "./probe";

const DELAYS_MS = [2_000, 2_500, 3_000, 3_500, 4_000];
const RETRIES_MS = [250, 500, 1_000];
const SHARE_STEP_MS = 250;

export type Spread = { count: number; p50: number | null; p90: number | null; max: number | null };
export type Setting = { delayMs: number; retryMs: number; averageMs: number; p90Ms: number; requestsPerBlock: number };

export function spread(values: readonly number[]): Spread {
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, p50: percentile(sorted, 0.5), p90: percentile(sorted, 0.9), max: sorted.at(-1) ?? null };
}

/**
 * What polling at `delayMs`, then every `retryMs`, would have done on these arrivals. The delay is
 * from the slot's start; the answer's own travel time is not in it.
 */
export function compareSetting(arrivals: readonly number[], delayMs: number, retryMs: number): Setting {
  const retries = arrivals.map((arrival) => Math.max(0, Math.ceil((arrival - delayMs) / retryMs)));
  const seen = retries.map((count) => delayMs + count * retryMs);
  return {
    delayMs, retryMs,
    averageMs: average(seen),
    p90Ms: spread(seen).p90 ?? 0,
    requestsPerBlock: 1 + average(retries),
  };
}

/** Of the blocks asked about at each offset, how many were there. A block once there counts as there at every later offset of its slot. */
export function shareByOffset(records: readonly SlotRecord[]): { offsetMs: number; asked: number; there: number }[] {
  const bins = new Map<number, { asked: number; there: number }>();
  for (const record of records.filter(({ block }) => block)) {
    for (const { sentMs, outcome } of record.polls) {
      if (outcome === "has") {
        for (let offset = bin(sentMs); offset <= 8_000; offset += 1_000) count(bins, offset, true);
      } else if (outcome === "missing") count(bins, bin(sentMs), false);
    }
  }
  return [...bins].sort(([a], [b]) => a - b).map(([offsetMs, entry]) => ({ offsetMs, ...entry }));
}

/** Whether plain requests agree with the push: how many polls missed a block already pushed, and how many had one not pushed yet. */
export function pushAgainstPolls(records: readonly SlotRecord[]) {
  const pushed = records.filter((record) => record.pushMs !== null);
  const late = pushed.flatMap(({ pushMs, polls }) => polls.filter(({ sentMs, outcome }) => outcome === "missing" && sentMs > pushMs!).map(({ sentMs }) => sentMs - pushMs!));
  const early = pushed.flatMap(({ pushMs, polls }) => polls.filter(({ sentMs, tookMs, outcome }) => outcome === "has" && sentMs + tookMs < pushMs!).map(({ sentMs, tookMs }) => pushMs! - sentMs - tookMs));
  return { pushed: pushed.length, missedAfterPush: spread(late), hadBeforePush: spread(early) };
}

export function summaryLines(records: readonly SlotRecord[]): string[] {
  const blocks = records.filter(({ block }) => block);
  const pushes = blocks.flatMap(({ pushMs }) => pushMs === null ? [] : [pushMs]);
  const lines = [
    `${records.length} slots, ${blocks.length} blocks, ${records.length - blocks.length} without one`,
    `pushed: ${spreadText(spread(pushes))}`,
  ];
  if (blocks.some(({ polls }) => polls.length > 0)) {
    const agreement = pushAgainstPolls(blocks);
    lines.push(
      `polls that missed a block already pushed: ${spreadText(agreement.missedAfterPush)}`,
      `polls that had a block before its push: ${spreadText(agreement.hadBeforePush)}`,
      `poll outcomes: ${outcomes(blocks.flatMap(({ polls }) => polls))}`,
      "share of blocks there when asked at:",
      ...shareByOffset(blocks).map(({ offsetMs, asked, there }) => `  ${(offsetMs / 1000).toFixed(2)} s  ${there}/${asked}  ${Math.round(100 * there / asked)}%`),
      `confirmation, first try: ${outcomes(blocks.flatMap(({ confirmations }) => confirmations.slice(0, 1)))}`,
      `confirmation, first try sent: ${spreadText(spread(blocks.flatMap(({ confirmations }) => confirmations.slice(0, 1).map(({ sentMs }) => sentMs))))}`,
      `confirmed, answer in hand: ${spreadText(spread(blocks.flatMap(({ confirmations }) => answeredAt(confirmations))))}`,
      ...logLines(blocks),
    );
  }
  if (pushes.length > 0) {
    lines.push("settings on the pushed arrivals (average / 90% to a seen head, head requests per block):");
    for (const delayMs of DELAYS_MS) {
      for (const retryMs of RETRIES_MS) {
        const setting = compareSetting(pushes, delayMs, retryMs);
        lines.push(`  first ${delayMs} ms, again every ${retryMs} ms: ${Math.round(setting.averageMs)} / ${Math.round(setting.p90Ms)} ms, ${setting.requestsPerBlock.toFixed(2)}`);
      }
    }
    lines.push(`  push: ${Math.round(average(pushes))} / ${Math.round(spread(pushes).p90!)} ms, 0`);
  }
  return lines;
}

function logLines(blocks: readonly SlotRecord[]): string[] {
  const byEndpoint = new Map<string, LogAttempt[][]>();
  for (const { logs } of blocks) {
    for (const { endpoint, attempts } of logs) byEndpoint.set(endpoint, [...byEndpoint.get(endpoint) ?? [], attempts]);
  }
  return [...byEndpoint].flatMap(([endpoint, reads]) => {
    const answers = reads.flat().filter(({ logs }) => logs !== null);
    const compared = answers.filter(({ complete }) => complete !== null);
    const host = new URL(endpoint).host;
    return [
      `logs on ${host}, first try: ${outcomes(reads.flatMap((attempts) => attempts.slice(0, 1)))}`,
      `logs on ${host}, answer in hand: ${spreadText(spread(reads.flatMap(answeredAt)))}`,
      `logs on ${host}, compared with a later read: ${compared.length}, different: ${compared.filter(({ complete }) => !complete).length}`,
    ];
  });
}

function answeredAt(attempts: readonly Attempt[]): number[] {
  return attempts.filter(({ outcome }) => outcome === "has").map(({ sentMs, tookMs }) => sentMs + tookMs);
}

function outcomes(attempts: readonly Attempt[]): string {
  const counts = new Map<string, number>();
  for (const { outcome } of attempts) counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  return [...counts].map(([outcome, times]) => `${outcome} ${times}`).join(", ") || "none";
}

function spreadText({ count: times, p50, p90, max }: Spread): string {
  return times === 0 ? "none" : `${times}, half by ${Math.round(p50!)} ms, 90% by ${Math.round(p90!)} ms, last ${Math.round(max!)} ms`;
}

function count(bins: Map<number, { asked: number; there: number }>, offset: number, there: boolean): void {
  const entry = bins.get(offset) ?? { asked: 0, there: 0 };
  bins.set(offset, { asked: entry.asked + 1, there: entry.there + (there ? 1 : 0) });
}

function bin(ms: number): number {
  return Math.floor(ms / SHARE_STEP_MS) * SHARE_STEP_MS;
}

function average(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function percentile(sorted: readonly number[], share: number): number | null {
  return sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)]!;
}
