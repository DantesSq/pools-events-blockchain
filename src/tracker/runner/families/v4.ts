import type { V4Deployment } from "@/pools/v4/core/types";
import type { RedisPublisher } from "@/redis/publisher";
import type { BlockRef } from "@/tracker/discovery/types";
import type { BlockHeader, HeadUpdate } from "@/tracker/logs/types";
import { V4Workflow, type V4StepResult } from "@/tracker/v4/workflow";
import type { EffectiveWhitelist } from "@/tracker/whitelist/manager";
import { headReached } from "../head-reached";
import { describeWaiting, type FamilyPublishOptions, type FamilyRunner, type FamilyStepResult, type OnProcessedHook, type SharedFamilyDeps } from "./types";

/** One PoolManager: a chain with several has a runner, a stream and a cursor for each. */
export class V4Runner implements FamilyRunner {
  readonly id: string;
  readonly metricName: string;
  private readonly poolManager: string;
  private readonly workflow: V4Workflow;
  private lastStep: { poolManager: string; step: V4StepResult; pools: number } | undefined;
  private finalCheckpoint: { poolManager: string; cursor: Readonly<BlockRef> } | undefined;

  constructor(deps: SharedFamilyDeps, deployment: V4Deployment) {
    const { db, registry, pool, tracker, config, tip, bans, blockLogs, metrics } = deps;
    this.poolManager = deployment.poolManager.toLowerCase();
    this.id = `v4:${this.poolManager}`;
    this.metricName = `state:v4:${this.poolManager}`;
    this.workflow = new V4Workflow({
      db, registry, pool, tracker, config, deployment, tip, bans, blockLogs, metrics: metrics.stream(this.metricName),
    });
  }

  async step(update: HeadUpdate, whitelist: EffectiveWhitelist, onProcessed?: OnProcessedHook): Promise<FamilyStepResult> {
    const step = await this.workflow.step(update, whitelist, onProcessed);
    const pools = this.workflow.stream?.statuses().size ?? 0;
    this.lastStep = { poolManager: this.poolManager, step, pools };
    const logLine = `v4 ${step.kind}, cursor ${this.workflow.stream?.cursor().number ?? "none"}, ${pools} pools${describeWaiting("pools" in step ? step.pools : undefined)}`;
    return { step, head: headReached(step), logLine };
  }

  async publish(publisher: RedisPublisher, head: BlockHeader, options?: FamilyPublishOptions): Promise<void> {
    if (this.workflow.stream) await publisher.publishV4(this.workflow.stream, head, options);
  }

  checkpointNow(): void {
    try {
      const cursor = this.workflow.checkpointNow();
      if (cursor) this.finalCheckpoint = { poolManager: this.poolManager, cursor };
    } catch (error) {
      console.error(`[tracker] final v4 checkpoint not saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  report(): {
    lastV4Step: { poolManager: string; step: V4StepResult; pools: number } | undefined;
    finalV4Checkpoint: { poolManager: string; cursor: Readonly<BlockRef> } | undefined;
  } {
    return { lastV4Step: this.lastStep, finalV4Checkpoint: this.finalCheckpoint };
  }
}
