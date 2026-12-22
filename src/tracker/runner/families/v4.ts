import type { V4Deployment } from "@/pools/v4/core/types";
import type { BlockRef } from "@/tracker/discovery/types";
import { V4Workflow, type V4StepResult } from "@/tracker/v4/workflow";
import { headReached } from "../head-reached";
import { describeWaiting, type FamilyRunner, type SharedFamilyDeps } from "./types";

export function createV4Runners(deps: SharedFamilyDeps, deployments: readonly V4Deployment[]): {
  runners: FamilyRunner[];
  report: () => {
    lastV4Steps: { poolManager: string; step: V4StepResult; pools: number }[];
    finalV4Checkpoints: { poolManager: string; cursor: Readonly<BlockRef> }[];
  };
} {
  const { db, registry, pool, tracker, config, tip, bans, blockLogs, metrics } = deps;
  const managers: string[] = [];
  const lastByManager = new Map<string, { poolManager: string; step: V4StepResult; pools: number }>();
  const finalV4Checkpoints: { poolManager: string; cursor: Readonly<BlockRef> }[] = [];

  const runners: FamilyRunner[] = deployments.map((deployment) => {
    const poolManager = deployment.poolManager.toLowerCase();
    managers.push(poolManager);
    const metricName = `state:v4:${poolManager}`;
    const workflow = new V4Workflow({
      db, registry, pool, tracker, config, deployment, tip, bans, blockLogs, metrics: metrics.stream(metricName),
    });

    return {
      id: `v4:${poolManager}`,
      metricName,
      async step(update, whitelist, onProcessed) {
        const step = await workflow.step(update, whitelist, onProcessed);
        const pools = workflow.stream?.statuses().size ?? 0;
        lastByManager.set(poolManager, { poolManager, step, pools });
        const logLine = `v4 ${step.kind}, cursor ${workflow.stream?.cursor().number ?? "none"}, ${pools} pools${describeWaiting("pools" in step ? step.pools : undefined)}`;
        return { step, head: headReached(step), logLine };
      },
      async publish(publisher, head, options) {
        if (workflow.stream) await publisher.publishV4(workflow.stream, head, options);
      },
      checkpointNow() {
        try {
          const cursor = workflow.checkpointNow();
          if (cursor) finalV4Checkpoints.push({ poolManager, cursor });
        } catch (error) {
          console.error(`[tracker] final v4 checkpoint not saved: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    };
  });

  return {
    runners,
    report: () => ({
      lastV4Steps: managers.flatMap((manager) => {
        const entry = lastByManager.get(manager);
        return entry ? [entry] : [];
      }),
      finalV4Checkpoints,
    }),
  };
}
