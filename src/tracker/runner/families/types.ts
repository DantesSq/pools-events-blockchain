import type { ChainConfig } from "@/chains/types";
import type { RedisPublisher } from "@/redis/publisher";
import type { BanList } from "@/sources/bans";
import type { AlgebraStepResult } from "@/tracker/algebra/workflow";
import type { TrackerDb } from "@/tracker/db/open";
import type { TipPools } from "@/tracker/discovery/tip-pools";
import type { BlockRef } from "@/tracker/discovery/types";
import type { BlockLogs } from "@/tracker/logs/block-logs";
import type { HeadTracker } from "@/tracker/logs/head-tracker";
import type { BlockHeader, HeadUpdate } from "@/tracker/logs/types";
import type { createTrackerMetrics } from "@/tracker/metrics/collector";
import type { RpcPool } from "@/tracker/providers/pool";
import type { MembershipUpdate } from "@/tracker/state/plan-membership";
import type { V2StepResult } from "@/tracker/v2/workflow";
import type { V3StepResult } from "@/tracker/v3/workflow";
import type { V4StepResult } from "@/tracker/v4/workflow";
import type { EffectiveWhitelist } from "@/tracker/whitelist/manager";

export type FamilyStepResult = {
  step: { kind: string; poll?: { kind: string } };
  head: BlockHeader | undefined;
  logLine: string;
};

export type OnProcessedHook = (head: BlockHeader) => Promise<void> | void;

export type FamilyPublishOptions = {
  /** Skip the Redis write when the head did not move and no pool records or removals changed. */
  skipIfUnchanged?: boolean;
};

/**
 * Uniform runner interface for one state stream (v2, v3, algebra, or one v4 PoolManager).
 * Keeps `main.ts` and `cycle.ts` family-agnostic while preserving per-family report fields.
 */
export interface FamilyRunner {
  readonly id: string;
  readonly metricName: string;
  step(update: HeadUpdate, whitelist: EffectiveWhitelist, onProcessed?: OnProcessedHook): Promise<FamilyStepResult>;
  publish(publisher: RedisPublisher, head: BlockHeader, options?: FamilyPublishOptions): Promise<void>;
  checkpointNow(): void;
}

export type FamilyReportFields = {
  lastStep: V2StepResult | undefined;
  lastV4Steps: { poolManager: string; step: V4StepResult; pools: number }[];
  lastV3Step: { step: V3StepResult; pools: number } | undefined;
  lastAlgebraStep: { step: AlgebraStepResult; pools: number } | undefined;
  finalCheckpoint: Readonly<BlockRef> | undefined;
  finalV4Checkpoints: { poolManager: string; cursor: Readonly<BlockRef> }[];
  finalV3Checkpoint: Readonly<BlockRef> | undefined;
  finalAlgebraCheckpoint: Readonly<BlockRef> | undefined;
};

export interface FamilyRunners {
  readonly list: readonly FamilyRunner[];
  /** Saves a final checkpoint for every active family on a clean stop; logs and continues on error. */
  checkpointAll(): void;
  /** Snapshot of per-family step results and final checkpoints for the JSON run report. */
  reportFields(): FamilyReportFields;
}

export type SharedFamilyDeps = {
  db: TrackerDb;
  registry?: TrackerDb;
  pool: RpcPool;
  tracker: HeadTracker;
  config: ChainConfig;
  tip?: TipPools;
  bans?: BanList;
  blockLogs: BlockLogs;
  metrics: ReturnType<typeof createTrackerMetrics>;
};

export type CreateFamilyRunnersOptions = SharedFamilyDeps & {
  options: { v4: boolean; v3: boolean; algebra: boolean };
};

/** `, 1200 waiting`: the new pools a limited step left for the next ones. */
export function describeWaiting(update: MembershipUpdate | undefined): string {
  return update?.waiting ? `, ${update.waiting} waiting` : "";
}
