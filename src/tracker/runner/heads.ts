import type { HeadTracker } from "../logs/head-tracker";
import type { HeadUpdate } from "../logs/types";
import type { StreamMetrics } from "../metrics/collector";
import { RpcError } from "../providers/errors";

/** The cycle's one head observation, shared by discovery and every state stream; a head that moved while it was being verified is retried next cycle. */
export async function pollHead(tracker: HeadTracker, metrics: StreamMetrics): Promise<HeadUpdate | undefined> {
  metrics.poll();
  try {
    const update = await tracker.poll();
    metrics.head(update);
    return update;
  } catch (error) {
    metrics.error(error);
    if (error instanceof RpcError && error.kind === "head-moved") return undefined;
    throw error;
  }
}
