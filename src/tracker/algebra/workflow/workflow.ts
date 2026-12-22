import type { ChainConfig } from "@/chains/types";
import { streamIdOf } from "@/redis/publisher";
import type { BanList } from "@/sources/bans";
import type { TrackerDb } from "../../db/open";
import type { TipPools } from "../../discovery/tip-pools";
import type { BlockRef } from "../../discovery/types";
import type { BlockLogs } from "../../logs/block-logs";
import type { HeadTracker } from "../../logs/head-tracker";
import type { BlockHeader, HeadUpdate } from "../../logs/types";
import type { StreamMetrics } from "../../metrics/collector";
import type { RpcPool } from "../../providers/pool";
import { isCheckpointDue } from "../../state/checkpoints/due";
import { saveCheckpoint } from "../../state/checkpoints/save";
import type { PollResult } from "../../state/poll";
import { ReadBatches } from "../../state/read-batches";
import { RegistryPools } from "../../state/registry-pools";
import type { PoolId } from "../../state/undo-journal";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import { updateTrackedAlgebraPools, type AlgebraPoolsUpdate } from "../selection";
import {
  algebraStateEvents,
  createAlgebraPoller,
  createAlgebraStream,
  encodeAlgebraState,
  type AlgebraPoller,
  type AlgebraStream,
} from "../state";
import { restoreAlgebraStream } from "./restore";

type Tracked = { stream: AlgebraStream; poller: AlgebraPoller; batches: ReadBatches };
type Start = "start" | "recovery";

export type AlgebraStepResult =
  | { kind: "restored"; reason: Start; cursor: Readonly<BlockRef> }
  | { kind: "snapshotted"; reason: Start | "gap"; cursor: Readonly<BlockRef>; pools: AlgebraPoolsUpdate; checkpoint: Readonly<BlockRef> }
  | { kind: "polled"; poll: PollResult; pools?: AlgebraPoolsUpdate; checkpoint?: Readonly<BlockRef>; filling?: boolean };

export type AlgebraWorkflowOptions = {
  db: TrackerDb;
  registry?: TrackerDb;
  pool: RpcPool;
  tracker: HeadTracker;
  config: Pick<ChainConfig, "chain" | "reorgDepth" | "getLogs" | "stateGapThresholdBlocks" | "checkpointIntervalBlocks" | "multicall3" | "poolReadsPerStep">;
  tip?: Pick<TipPools, "pools">;
  bans?: Pick<BanList, "pools">;
  blockLogs?: BlockLogs;
  metrics?: StreamMetrics;
};

/**
 * Keeps the chain's Algebra pools (1.9 and Integral) tracked, one `step` per shared head update.
 * Mirrors `V3Workflow`: one chain-wide stream across all Algebra deployments on the chain.
 */
export class AlgebraWorkflow {
  private readonly options: AlgebraWorkflowOptions;
  private readonly checkpointEvery: bigint;
  private readonly registry: RegistryPools;
  private tracked: Tracked | undefined;
  private lastSaved: Readonly<BlockRef> | undefined;
  private stepping = false;
  private uninitialized = new Set<PoolId>();

  constructor(options: AlgebraWorkflowOptions) {
    const interval = options.config.checkpointIntervalBlocks;
    if (interval === undefined || !Number.isSafeInteger(interval) || interval < 1) {
      throw new Error("Invalid checkpoint interval");
    }
    // refuses a chain without an algebra protocol now, not at the first step
    algebraStateEvents(options.config.chain);
    this.options = options;
    this.checkpointEvery = BigInt(interval);
    this.registry = new RegistryPools({
      registry: options.registry ?? options.db,
      copy: options.registry && options.db,
      scope: { chain: options.config.chain, family: "algebra" },
      tip: options.tip,
    });
  }

  get stream(): AlgebraStream | undefined {
    return this.tracked?.stream;
  }

  get poller(): AlgebraPoller | undefined {
    return this.tracked?.poller;
  }

  checkpointNow(): Readonly<BlockRef> | undefined {
    return this.tracked ? this.save(this.tracked.stream) : undefined;
  }

  async step(update: HeadUpdate, whitelist: EffectiveWhitelist, onProcessed?: (head: BlockHeader) => Promise<void> | void): Promise<AlgebraStepResult> {
    if (this.stepping) throw new Error("algebra workflow steps must not overlap");
    this.stepping = true;
    try {
      return await this.advance(update, whitelist, onProcessed);
    } finally {
      this.stepping = false;
    }
  }

  private async advance(update: HeadUpdate, whitelist: EffectiveWhitelist, onProcessed?: (head: BlockHeader) => Promise<void> | void): Promise<AlgebraStepResult> {
    if (update.kind === "recovery-required") {
      throw new Error("Head tracker found no common ancestor; state tracking cannot continue");
    }

    const tracked = this.tracked;
    if (!tracked) return this.bootstrap(update.head, whitelist, "start");

    const poll = await tracked.poller.poll(update);
    switch (poll.kind) {
      case "snapshot-required":
        return this.snapshot(update.head, whitelist, "gap");

      case "recovery-required":
        this.tracked = undefined;
        return this.bootstrap(update.head, whitelist, "recovery");

      case "processed": {
        if (onProcessed && !tracked.batches.filling) await onProcessed(poll.head);
        const due = isCheckpointDue(this.lastSaved, tracked.stream.cursor(), this.checkpointEvery);
        const pools = await this.update(tracked, whitelist, due);
        return {
          kind: "polled",
          poll,
          pools,
          checkpoint: due ? this.save(tracked.stream) : undefined,
          filling: tracked.batches.filling || undefined,
        };
      }

      default:
        return { kind: "polled", poll };
    }
  }

  private async bootstrap(head: Readonly<BlockRef>, whitelist: EffectiveWhitelist, reason: Start): Promise<AlgebraStepResult> {
    const { db, pool, config } = this.options;
    const restored = await restoreAlgebraStream({ db, pool, config });
    if (restored.kind !== "restored") return this.snapshot(head, whitelist, reason);

    this.tracked = this.track(restored.stream);
    this.lastSaved = restored.stream.cursor();
    this.uninitialized.clear();
    return { kind: "restored", reason, cursor: this.lastSaved };
  }

  private async snapshot(head: Readonly<BlockRef>, whitelist: EffectiveWhitelist, reason: Start | "gap"): Promise<AlgebraStepResult> {
    const { config } = this.options;
    const next = this.track(
      createAlgebraStream({ chain: config.chain, reorgDepth: config.reorgDepth, initial: { cursor: head, states: new Map() } }),
    );
    const pools = await this.update(next, whitelist, true);
    this.tracked = next;
    return { kind: "snapshotted", reason, cursor: next.stream.cursor(), pools, checkpoint: this.save(next.stream) };
  }

  private track(stream: AlgebraStream): Tracked {
    const { pool, tracker, config, metrics, blockLogs } = this.options;
    return {
      stream,
      poller: createAlgebraPoller({ pool, tracker, config, stream, metrics, blockLogs }),
      batches: new ReadBatches(config.poolReadsPerStep),
    };
  }

  private async update(tracked: Tracked, whitelist: EffectiveWhitelist, recheck: boolean): Promise<AlgebraPoolsUpdate> {
    const { pool, config, bans } = this.options;
    const pools = await updateTrackedAlgebraPools({
      registry: this.registry,
      pool,
      multicall3: config.multicall3,
      whitelist,
      stream: tracked.stream,
      poller: tracked.poller,
      batches: tracked.batches,
      uninitialized: recheck ? new Set() : this.uninitialized,
      banned: bans?.pools(streamIdOf(tracked.stream.scope)),
    });
    const { leftOut } = tracked.batches;
    if (recheck) {
      this.uninitialized = new Set([...pools.uninitialized, ...[...this.uninitialized].filter((poolId) => leftOut.has(poolId))]);
    } else {
      for (const poolId of pools.uninitialized) this.uninitialized.add(poolId);
    }
    return pools;
  }

  private save(stream: AlgebraStream): Readonly<BlockRef> {
    this.lastSaved = saveCheckpoint({ db: this.options.db, stream, encodeState: encodeAlgebraState });
    return this.lastSaved;
  }
}
