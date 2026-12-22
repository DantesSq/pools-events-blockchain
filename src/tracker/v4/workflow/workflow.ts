import type { ChainConfig } from "@/chains/types";
import type { V4Deployment } from "@/pools/v4/core/types";
import { streamIdOf } from "@/redis/publisher";
import type { BanList } from "@/sources/bans";
import type { TrackerDb } from "../../db/open";
import type { TipPools } from "../../discovery/tip-pools";
import type { BlockLogs } from "../../logs/block-logs";
import type { BlockRef } from "../../discovery/types";
import type { HeadTracker } from "../../logs/head-tracker";
import type { BlockHeader, HeadUpdate } from "../../logs/types";
import type { StreamMetrics } from "../../metrics/collector";
import type { RpcPool } from "../../providers/pool";
import { isCheckpointDue } from "../../state/checkpoints/due";
import { saveCheckpoint } from "../../state/checkpoints/save";
import type { PollResult } from "../../state/poll";
import { ReadBatches } from "../../state/read-batches";
import { RegistryPools } from "../../state/registry-pools";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import { updateTrackedV4Pools, type V4PoolsUpdate } from "../selection";
import { createV4Poller, createV4Stream, encodeV4State, type V4Poller, type V4Stream } from "../state";
import { restoreV4Stream } from "./restore";

type Tracked = { stream: V4Stream; poller: V4Poller; batches: ReadBatches };
type Start = "start" | "recovery";

export type V4StepResult =
  | { kind: "restored"; reason: Start; cursor: Readonly<BlockRef> }
  | { kind: "snapshotted"; reason: Start | "gap"; cursor: Readonly<BlockRef>; pools: V4PoolsUpdate; checkpoint: Readonly<BlockRef> }
  /** `filling`: the stream does not hold every pool yet that it should (`ReadBatches`) */
  | { kind: "polled"; poll: PollResult; pools?: V4PoolsUpdate; checkpoint?: Readonly<BlockRef>; filling?: boolean };

export type V4WorkflowOptions = {
  db: TrackerDb;
  /** the registry's file on a chain with `separateRegistry`: the pools are read from it and copied to `db` (D82) */
  registry?: TrackerDb;
  pool: RpcPool;
  tracker: HeadTracker;
  config: Pick<ChainConfig, "chain" | "reorgDepth" | "getLogs" | "stateGapThresholdBlocks" | "checkpointIntervalBlocks" | "v4ReplayLimitBlocks" | "poolReadsPerStep">;
  deployment: Pick<V4Deployment, "poolManager" | "stateView" | "multicall3">;
  tip?: Pick<TipPools, "pools">;
  /** the ban list (D65): its pools are asked for on every step, so a ban or its lifting shows on the next one */
  bans?: Pick<BanList, "pools">;
  blockLogs?: BlockLogs;
  metrics?: StreamMetrics;
};

/**
 * Keeps one PoolManager's pools tracked, one `step` per shared head update. The stream and its
 * poller are replaced together: by the newest canonical checkpoint on start or recovery, otherwise
 * by a snapshot at head — also when a gap is too long to replay.
 */
export class V4Workflow {
  private readonly options: V4WorkflowOptions;
  private readonly checkpointEvery: bigint;
  private readonly registry: RegistryPools;
  private tracked: Tracked | undefined;
  private lastSaved: Readonly<BlockRef> | undefined;
  private stepping = false;

  constructor(options: V4WorkflowOptions) {
    const interval = options.config.checkpointIntervalBlocks;
    if (interval === undefined || !Number.isSafeInteger(interval) || interval < 1) throw new Error("Invalid checkpoint interval");
    this.options = options;
    this.checkpointEvery = BigInt(interval);
    this.registry = new RegistryPools({ registry: options.registry ?? options.db, copy: options.registry && options.db,
      scope: { chain: options.config.chain, family: "v4" }, tip: options.tip });
  }

  get stream(): V4Stream | undefined {
    return this.tracked?.stream;
  }

  get poller(): V4Poller | undefined {
    return this.tracked?.poller;
  }

  /** The stream as it stands, saved outside the schedule: on a clean stop, a restart replays from exactly here. */
  checkpointNow(): Readonly<BlockRef> | undefined {
    return this.tracked ? this.save(this.tracked.stream) : undefined;
  }

  /** `whitelist` is the effective set at this update; steps never overlap. `onProcessed` runs right after log replay, before slow admission/reband multicalls. */
  async step(update: HeadUpdate, whitelist: EffectiveWhitelist, onProcessed?: (head: BlockHeader) => Promise<void> | void): Promise<V4StepResult> {
    if (this.stepping) throw new Error("v4 workflow steps must not overlap");
    this.stepping = true;
    try {
      return await this.advance(update, whitelist, onProcessed);
    } finally {
      this.stepping = false;
    }
  }

  private async advance(update: HeadUpdate, whitelist: EffectiveWhitelist, onProcessed?: (head: BlockHeader) => Promise<void> | void): Promise<V4StepResult> {
    // The head journal itself is lost: no checkpoint or snapshot of this stream can repair that.
    if (update.kind === "recovery-required") throw new Error("Head tracker found no common ancestor; state tracking cannot continue");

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
        const pools = await this.update(tracked, whitelist);
        const due = isCheckpointDue(this.lastSaved, tracked.stream.cursor(), this.checkpointEvery);
        return { kind: "polled", poll, pools, checkpoint: due ? this.save(tracked.stream) : undefined, filling: tracked.batches.filling || undefined };
      }

      // initialized, waiting, retry: the cursor did not move to a new head, so there is nothing to admit at
      default:
        return { kind: "polled", poll };
    }
  }

  private async bootstrap(head: Readonly<BlockRef>, whitelist: EffectiveWhitelist, reason: Start): Promise<V4StepResult> {
    const { db, pool, config, deployment } = this.options;

    const restored = await restoreV4Stream({ db, pool, config, poolManager: deployment.poolManager });
    if (restored.kind !== "restored") return this.snapshot(head, whitelist, reason);

    // Not polled until the next update: this one may be a reorg the restored stream holds no undo history for.
    this.tracked = this.track(restored.stream);
    this.lastSaved = restored.stream.cursor();
    return { kind: "restored", reason, cursor: this.lastSaved };
  }

  private async snapshot(head: Readonly<BlockRef>, whitelist: EffectiveWhitelist, reason: Start | "gap"): Promise<V4StepResult> {
    const { config, deployment } = this.options;

    const next = this.track(createV4Stream({ chain: config.chain, poolManager: deployment.poolManager, reorgDepth: config.reorgDepth, initial: { cursor: head, states: new Map() } }));
    // Installed only after its pinned read succeeds: a failure keeps the previous stream, and the next step retries at a newer head.
    const pools = await this.update(next, whitelist);
    this.tracked = next;
    return { kind: "snapshotted", reason, cursor: next.stream.cursor(), pools, checkpoint: this.save(next.stream) };
  }

  private track(stream: V4Stream): Tracked {
    const { pool, tracker, config, metrics, blockLogs } = this.options;
    return {
      stream, batches: new ReadBatches(config.poolReadsPerStep),
      poller: createV4Poller({ pool, tracker, config, stream, metrics, blockLogs, replayLimitBlocks: config.v4ReplayLimitBlocks }),
    };
  }

  private update(tracked: Tracked, whitelist: EffectiveWhitelist): Promise<V4PoolsUpdate> {
    const { pool, deployment, bans } = this.options;
    // the ban list names a stream as the Redis contract does
    const banned = bans?.pools(streamIdOf(tracked.stream.scope));
    return updateTrackedV4Pools({ registry: this.registry, pool, deployment, whitelist, stream: tracked.stream, poller: tracked.poller, batches: tracked.batches, banned });
  }

  private save(stream: V4Stream): Readonly<BlockRef> {
    this.lastSaved = saveCheckpoint({ db: this.options.db, stream, encodeState: encodeV4State });
    return this.lastSaved;
  }
}
