import type { StreamId, WireHead } from "@/redis/contract";
import type { Coverage } from "./coverage";
import { formatDuration } from "./duration";

/**
 * One problem as one check sees it. The same `subject` on the next check is the same problem, even
 * when its `detail` has changed. `since` is when it began, where the data says so.
 */
export type Finding = { subject: string; detail: string; since?: number };

/**
 * A stream is late when nothing was published for `holdMs`, counted from the last record seen, or
 * from the watcher's start when there was none. While it still publishes, it is late when its block
 * is `holdMs` old: the tracker rewrites a head that does not move every 30 s, so only the block's
 * own time shows a tracker whose view is stuck.
 */
export function streamFinding(stream: StreamId, last: WireHead | undefined, now: number, holdMs: number, startedAt: number): Finding | undefined {
  const publishedAt = last?.publishedAt ?? startedAt;
  if (now - publishedAt >= holdMs) {
    const block = last ? `, last block ${last.block}` : "";
    return { subject: stream, detail: `nothing published for ${formatDuration(now - publishedAt)}${block}`, since: publishedAt };
  }
  if (last?.blockTime === null || last?.blockTime === undefined) return undefined;
  const blockAt = last.blockTime * 1000;
  if (now - blockAt < holdMs) return undefined;
  return { subject: stream, detail: `block ${last.block} is ${formatDuration(now - blockAt)} old, no newer one`, since: blockAt };
}

/**
 * Discovery reads `discoveryConfirmations` behind the head, so a deployment further back than
 * `allowedLag` has stopped: a page withheld, or too far behind to be read at all.
 */
export function discoveryFindings(coverage: readonly Coverage[], head: number, allowedLag: number): Finding[] {
  return coverage.filter(({ coveredTo }) => head - coveredTo > allowedLag).map(({ deployment, coveredTo }) => ({
    subject: `discovery ${deployment}`, detail: `covered to block ${coveredTo}, ${head - coveredTo} blocks behind the head`,
  }));
}
