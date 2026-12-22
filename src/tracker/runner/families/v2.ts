import type { BlockRef } from "@/tracker/discovery/types";
import { V2Workflow, type V2StepResult } from "@/tracker/v2/workflow";
import { headReached } from "../head-reached";
import { describeWaiting, type FamilyRunner, type SharedFamilyDeps } from "./types";

export function createV2Runner(deps: SharedFamilyDeps): {
  runner: FamilyRunner;
  report: () => { lastStep: V2StepResult | undefined; finalCheckpoint: Readonly<BlockRef> | undefined };
} {
  const { db, registry, pool, tracker, config, tip, bans, blockLogs, metrics } = deps;
  const v2 = new V2Workflow({ db, registry, pool, tracker, config, tip, bans, blockLogs, metrics: metrics.stream("state:v2") });
  let lastStep: V2StepResult | undefined;
  let finalCheckpoint: Readonly<BlockRef> | undefined;

  const runner: FamilyRunner = {
    id: "v2",
    metricName: "state:v2",
    async step(update, whitelist, onProcessed) {
      const step = await v2.step(update, whitelist, onProcessed);
      lastStep = step;
      const logLine = `v2 ${step.kind}, cursor ${v2.stream?.cursor().number ?? "none"}${describeWaiting("pairs" in step ? step.pairs : undefined)}`;
      return { step, head: headReached(step), logLine };
    },
    async publish(publisher, head, options) {
      if (v2.stream) await publisher.publishV2(v2.stream, head, v2.fees, options);
    },
    checkpointNow() {
      try { finalCheckpoint = v2.checkpointNow(); }
      catch (error) { console.error(`[tracker] final checkpoint not saved: ${error instanceof Error ? error.message : String(error)}`); }
    },
  };

  return { runner, report: () => ({ lastStep, finalCheckpoint }) };
}
