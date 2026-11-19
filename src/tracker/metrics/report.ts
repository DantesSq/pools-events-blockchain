import type { RpcPool } from "../providers/pool";
import type { createTrackerMetrics } from "./collector";

/** Reporting is best effort: an unavailable output must not stop discovery or state processing. */
export function startMetricsReporter(options: {
  metrics: ReturnType<typeof createTrackerMetrics>;
  pool: RpcPool;
  intervalMs?: number;
  write?: (line: string) => void;
}) {
  const { metrics, pool, intervalMs = 60_000, write = console.log } = options;
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) throw new Error("Invalid metrics interval");
  let reportingFailures = 0;
  function flush(): boolean {
    try {
      write(JSON.stringify({ type: "tracker-metrics", ...metrics.snapshot(), endpoints: pool.stats(), reportingFailures },
        (_key, value) => typeof value === "bigint" ? value.toString() : value));
      return true;
    } catch { reportingFailures++; return false; }
  }
  const timer = setInterval(flush, intervalMs);
  timer.unref();
  return { flush, stop: () => clearInterval(timer) };
}
