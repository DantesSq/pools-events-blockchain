import { AlgebraWorkflow, type AlgebraStepResult } from "@/tracker/algebra/workflow";
import type { BlockRef } from "@/tracker/discovery/types";
import { headReached } from "../head-reached";
import { describeWaiting, type FamilyRunner, type SharedFamilyDeps } from "./types";

export function createAlgebraRunner(deps: SharedFamilyDeps): {
  runner: FamilyRunner;
  report: () => { lastAlgebraStep: { step: AlgebraStepResult; pools: number } | undefined; finalAlgebraCheckpoint: Readonly<BlockRef> | undefined };
} {
  const { db, registry, pool, tracker, config, tip, bans, blockLogs, metrics } = deps;
  const algebra = new AlgebraWorkflow({ db, registry, pool, tracker, config, tip, bans, blockLogs, metrics: metrics.stream("state:algebra") });
  let lastAlgebraStep: { step: AlgebraStepResult; pools: number } | undefined;
  let finalAlgebraCheckpoint: Readonly<BlockRef> | undefined;

  const runner: FamilyRunner = {
    id: "algebra",
    metricName: "state:algebra",
    async step(update, whitelist, onProcessed) {
      const step = await algebra.step(update, whitelist, onProcessed);
      const pools = algebra.stream?.statuses().size ?? 0;
      lastAlgebraStep = { step, pools };
      const logLine = `algebra ${step.kind}, cursor ${algebra.stream?.cursor().number ?? "none"}, ${pools} pools${describeWaiting("pools" in step ? step.pools : undefined)}`;
      return { step, head: headReached(step), logLine };
    },
    async publish(publisher, head, options) {
      if (algebra.stream) await publisher.publishAlgebra(algebra.stream, head, options);
    },
    checkpointNow() {
      try { finalAlgebraCheckpoint = algebra.checkpointNow(); }
      catch (error) { console.error(`[tracker] final algebra checkpoint not saved: ${error instanceof Error ? error.message : String(error)}`); }
    },
  };

  return { runner, report: () => ({ lastAlgebraStep, finalAlgebraCheckpoint }) };
}
