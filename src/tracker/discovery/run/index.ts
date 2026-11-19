import { runById } from "./by-id";
import { runLogs } from "./logs";
import { prepareRun } from "./prepare";
import type { DiscoveryRunOptions, DiscoveryRunResult } from "./types";

export { discoveryStreamId, discoveryLogStreamId, discoveryPinStreamId } from "./streams";
export type { DiscoveryRunOptions, DiscoveryRunResult } from "./types";

export async function runDiscovery(options: DiscoveryRunOptions): Promise<DiscoveryRunResult> {
  const prepared = await prepareRun(options);
  const { source } = options;
  return source.id === "logs"
    ? runLogs(options, source, prepared)
    : runById(options, source, prepared);
}
