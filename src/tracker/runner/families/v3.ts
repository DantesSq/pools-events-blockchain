import type { RedisPublisher } from "@/redis/publisher";
import type { BlockRef } from "@/tracker/discovery/types";
import type { BlockHeader, HeadUpdate } from "@/tracker/logs/types";
import { V3Workflow, type V3StepResult } from "@/tracker/v3/workflow";
import type { EffectiveWhitelist } from "@/tracker/whitelist/manager";
import { headReached } from "../head-reached";
import { describeWaiting, type FamilyPublishOptions, type FamilyRunner, type FamilyStepResult, type OnProcessedHook, type SharedFamilyDeps } from "./types";

export class V3Runner implements FamilyRunner {
  readonly id = "v3";
  readonly metricName = "state:v3";
  private readonly workflow: V3Workflow;
  private lastStep: { step: V3StepResult; pools: number } | undefined;
  private finalCheckpoint: Readonly<BlockRef> | undefined;

  constructor(deps: SharedFamilyDeps) {
    const { db, registry, pool, tracker, config, tip, bans, blockLogs, metrics } = deps;
    this.workflow = new V3Workflow({ db, registry, pool, tracker, config, tip, bans, blockLogs, metrics: metrics.stream(this.metricName) });
  }

  async step(update: HeadUpdate, whitelist: EffectiveWhitelist, onProcessed?: OnProcessedHook): Promise<FamilyStepResult> {
    const step = await this.workflow.step(update, whitelist, onProcessed);
    const pools = this.workflow.stream?.statuses().size ?? 0;
    this.lastStep = { step, pools };
    const logLine = `v3 ${step.kind}, cursor ${this.workflow.stream?.cursor().number ?? "none"}, ${pools} pools${describeWaiting("pools" in step ? step.pools : undefined)}`;
    return { step, head: headReached(step), logLine };
  }

  async publish(publisher: RedisPublisher, head: BlockHeader, options?: FamilyPublishOptions): Promise<void> {
    if (this.workflow.stream) await publisher.publishV3(this.workflow.stream, head, this.workflow.fees, options);
  }

  checkpointNow(): void {
    try { this.finalCheckpoint = this.workflow.checkpointNow(); }
    catch (error) { console.error(`[tracker] final v3 checkpoint not saved: ${error instanceof Error ? error.message : String(error)}`); }
  }

  report(): { lastV3Step: { step: V3StepResult; pools: number } | undefined; finalV3Checkpoint: Readonly<BlockRef> | undefined } {
    return { lastV3Step: this.lastStep, finalV3Checkpoint: this.finalCheckpoint };
  }
}
