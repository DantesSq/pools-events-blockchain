import type { NormalizedChain } from "@/types/chains";
import type { BlockRef } from "../discovery/types";
import type { HeadUpdate } from "../logs/types";
import { RpcError } from "../providers/errors";
import type { StateStatus } from "../state/status";

/** Counts committed work even when a later page aborts the poll. Each stream owns its reorg sample. */
export function createTrackerMetrics(chain: NormalizedChain, now: () => number = Date.now) {
  const startedAt = now();
  const streams = new Map<string, ReturnType<typeof createStreamMetrics>>();
  return {
    stream(id: string) {
      let stream = streams.get(id);
      if (!stream) { stream = createStreamMetrics(id); streams.set(id, stream); }
      return stream;
    },
    snapshot() {
      return { chain, startedAt, elapsedMs: now() - startedAt, memory: memoryInUse(),
        streams: [...streams.values()].map((stream) => stream.snapshot()) };
    },
  };
}

/** The process's resident set and the heap in use, in MB: a long run that grows shows it here. */
function memoryInUse() {
  const { rss, heapUsed } = process.memoryUsage();
  return { rssMb: Math.round(rss / 1e6), heapUsedMb: Math.round(heapUsed / 1e6) };
}

/** Wall time of one kind of work, in milliseconds. */
export type Timing = { count: number; totalMs: number; maxMs: number };

function createStreamMetrics(streamId: string) {
  let polls = 0;
  let pages = 0;
  let logs = 0;
  let appliedLogs = 0;
  let reorgs = 0;
  let lastReorgDepth = 0n;
  let maxReorgDepth = 0n;
  let head: BlockRef | undefined;
  let cursor: BlockRef | undefined;
  let status: StateStatus | undefined;
  const errors: Record<string, number> = {};
  const timings: Record<string, Timing> = {};
  return {
    poll() { polls++; },
    head(update: HeadUpdate) {
      head = { number: update.head.number, hash: update.head.hash };
      if (update.kind === "reorg") {
        reorgs++;
        lastReorgDepth = update.previous.number - update.ancestor.number;
        if (lastReorgDepth > maxReorgDepth) maxReorgDepth = lastReorgDepth;
      }
    },
    page(count: number, applied = count) { pages++; logs += count; appliedLogs += applied; },
    error(error: unknown) {
      const kind = error instanceof RpcError ? error.kind : "other";
      errors[kind] = (errors[kind] ?? 0) + 1;
    },
    state(position: BlockRef, nextStatus: StateStatus) {
      cursor = { ...position };
      status = structuredClone(nextStatus);
    },
    time(label: string, ms: number) {
      const timing = timings[label] ??= { count: 0, totalMs: 0, maxMs: 0 };
      timing.count++;
      timing.totalMs += ms;
      if (ms > timing.maxMs) timing.maxMs = ms;
    },
    snapshot() {
      return structuredClone({ streamId, polls, pages, logs, appliedLogs, reorgs, lastReorgDepth,
        maxReorgDepth, head, cursor, status, errors, timings,
        lagBlocks: head && cursor ? (head.number > cursor.number ? head.number - cursor.number : 0n) : undefined });
    },
  };
}

export type StreamMetrics = ReturnType<ReturnType<typeof createTrackerMetrics>["stream"]>;
