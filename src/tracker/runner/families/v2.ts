import type { RedisPublisher } from "@/redis/publisher";
import type { BlockRef } from "@/tracker/discovery/types";
import type { BlockHeader, HeadUpdate } from "@/tracker/logs/types";
import { V2Workflow, type V2StepResult } from "@/tracker/v2/workflow";
import type { EffectiveWhitelist } from "@/tracker/whitelist/manager";
import { headReached } from "../head-reached";
import { describeWaiting, type FamilyPublishOptions, type FamilyRunner, type FamilyStepResult, type OnProcessedHook, type SharedFamilyDeps } from "./types";

export class V2Runner implements FamilyRunner {
  readonly id = "v2";
  readonly metricName = "state:v2";
  private readonly workflow: V2Workflow;
  private lastStep: V2StepResult | undefined;
  private finalCheckpoint: Readonly<BlockRef> | undefined;

  constructor(deps: SharedFamilyDeps) {
    const { db, registry, pool, tracker, config, tip, bans, blockLogs, metrics } = deps;
    this.workflow = new V2Workflow({ db, registry, pool, tracker, config, tip, bans, blockLogs, metrics: metrics.stream(this.metricName) });
  }

  async step(update: HeadUpdate, whitelist: EffectiveWhitelist, onProcessed?: OnProcessedHook): Promise<FamilyStepResult> {
    const step = await this.workflow.step(update, whitelist, onProcessed);
    this.lastStep = step;
    const logLine = `v2 ${step.kind}, cursor ${this.workflow.stream?.cursor().number ?? "none"}${describeWaiting("pairs" in step ? step.pairs : undefined)}`;
    return { step, head: headReached(step), logLine };
  }

  async publish(publisher: RedisPublisher, head: BlockHeader, options?: FamilyPublishOptions): Promise<void> {
    if (this.workflow.stream) await publisher.publishV2(this.workflow.stream, head, this.workflow.fees, options);
  }

  checkpointNow(): void {
    try { this.finalCheckpoint = this.workflow.checkpointNow(); }
    catch (error) { console.error(`[tracker] final checkpoint not saved: ${error instanceof Error ? error.message : String(error)}`); }
  }

  report(): { lastStep: V2StepResult | undefined; finalCheckpoint: Readonly<BlockRef> | undefined } {
    return { lastStep: this.lastStep, finalCheckpoint: this.finalCheckpoint };
  }
}
