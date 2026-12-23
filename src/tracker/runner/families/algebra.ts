import type { RedisPublisher } from "@/redis/publisher";
import { AlgebraWorkflow, type AlgebraStepResult } from "@/tracker/algebra/workflow";
import type { BlockRef } from "@/tracker/discovery/types";
import type { BlockHeader, HeadUpdate } from "@/tracker/logs/types";
import type { EffectiveWhitelist } from "@/tracker/whitelist/manager";
import { headReached } from "../head-reached";
import { describeWaiting, type FamilyPublishOptions, type FamilyRunner, type FamilyStepResult, type OnProcessedHook, type SharedFamilyDeps } from "./types";

export class AlgebraRunner implements FamilyRunner {
  readonly id = "algebra";
  readonly metricName = "state:algebra";
  private readonly workflow: AlgebraWorkflow;
  private lastStep: { step: AlgebraStepResult; pools: number } | undefined;
  private finalCheckpoint: Readonly<BlockRef> | undefined;

  constructor(deps: SharedFamilyDeps) {
    const { db, registry, pool, tracker, config, tip, bans, blockLogs, metrics } = deps;
    this.workflow = new AlgebraWorkflow({ db, registry, pool, tracker, config, tip, bans, blockLogs, metrics: metrics.stream(this.metricName) });
  }

  async step(update: HeadUpdate, whitelist: EffectiveWhitelist, onProcessed?: OnProcessedHook): Promise<FamilyStepResult> {
    const step = await this.workflow.step(update, whitelist, onProcessed);
    const pools = this.workflow.stream?.statuses().size ?? 0;
    this.lastStep = { step, pools };
    const logLine = `algebra ${step.kind}, cursor ${this.workflow.stream?.cursor().number ?? "none"}, ${pools} pools${describeWaiting("pools" in step ? step.pools : undefined)}`;
    return { step, head: headReached(step), logLine };
  }

  async publish(publisher: RedisPublisher, head: BlockHeader, options?: FamilyPublishOptions): Promise<void> {
    if (this.workflow.stream) await publisher.publishAlgebra(this.workflow.stream, head, options);
  }

  checkpointNow(): void {
    try { this.finalCheckpoint = this.workflow.checkpointNow(); }
    catch (error) { console.error(`[tracker] final algebra checkpoint not saved: ${error instanceof Error ? error.message : String(error)}`); }
  }

  report(): { lastAlgebraStep: { step: AlgebraStepResult; pools: number } | undefined; finalAlgebraCheckpoint: Readonly<BlockRef> | undefined } {
    return { lastAlgebraStep: this.lastStep, finalAlgebraCheckpoint: this.finalCheckpoint };
  }
}
