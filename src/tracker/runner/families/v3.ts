import type { BlockRef } from "@/tracker/discovery/types";
import { V3Workflow, type V3StepResult } from "@/tracker/v3/workflow";
import { headReached } from "../head-reached";
import { describeWaiting, type FamilyRunner, type SharedFamilyDeps } from "./types";

export function createV3Runner(deps: SharedFamilyDeps): {
  runner: FamilyRunner;
  report: () => { lastV3Step: { step: V3StepResult; pools: number } | undefined; finalV3Checkpoint: Readonly<BlockRef> | undefined };
} {
  const { db, registry, pool, tracker, config, tip, bans, blockLogs, metrics } = deps;
  const v3 = new V3Workflow({ db, registry, pool, tracker, config, tip, bans, blockLogs, metrics: metrics.stream("state:v3") });
  let lastV3Step: { step: V3StepResult; pools: number } | undefined;
  let finalV3Checkpoint: Readonly<BlockRef> | undefined;

  const runner: FamilyRunner = {
    id: "v3",
    metricName: "state:v3",
    async step(update, whitelist, onProcessed) {
      const step = await v3.step(update, whitelist, onProcessed);
      const pools = v3.stream?.statuses().size ?? 0;
      lastV3Step = { step, pools };
      const logLine = `v3 ${step.kind}, cursor ${v3.stream?.cursor().number ?? "none"}, ${pools} pools${describeWaiting("pools" in step ? step.pools : undefined)}`;
      return { step, head: headReached(step), logLine };
    },
    async publish(publisher, head, options) {
      if (v3.stream) await publisher.publishV3(v3.stream, head, v3.fees, options);
    },
    checkpointNow() {
      try { finalV3Checkpoint = v3.checkpointNow(); }
      catch (error) { console.error(`[tracker] final v3 checkpoint not saved: ${error instanceof Error ? error.message : String(error)}`); }
    },
  };

  return { runner, report: () => ({ lastV3Step, finalV3Checkpoint }) };
}
