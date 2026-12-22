import type { ChainConfig } from "@/chains/types";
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
import type { PoolId } from "../../state/undo-journal";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import { V3PoolFees } from "../fees/pool-fees";
import { updateTrackedV3Pools, type V3PoolsUpdate } from "../selection";
import { createV3Poller, createV3Stream, encodeV3State, v3StateEvents, type V3Poller, type V3Stream } from "../state";
import { restoreV3Stream } from "./restore";

type Tracked = { stream: V3Stream; poller: V3Poller; batches: ReadBatches };
type Start = "start" | "recovery";

export type V3StepResult =
  | { kind: "restored"; reason: Start; cursor: Readonly<BlockRef> }
  | { kind: "snapshotted"; reason: Start | "gap"; cursor: Readonly<BlockRef>; pools: V3PoolsUpdate; checkpoint: Readonly<BlockRef> }
  /** `filling`: the stream does not hold every pool yet that it should (`ReadBatches`) */
  | { kind: "polled"; poll: PollResult; pools?: V3PoolsUpdate; checkpoint?: Readonly<BlockRef>; filling?: boolean };

export type V3WorkflowOptions = {
  db: TrackerDb;
  /** the registry's file on a chain with `separateRegistry`: the pools are read from it and copied to `db` (D82) */
  registry?: TrackerDb;
  pool: RpcPool;
  tracker: HeadTracker;
  config: Pick<ChainConfig, "chain" | "reorgDepth" | "getLogs" | "stateGapThresholdBlocks" | "checkpointIntervalBlocks" | "multicall3" | "poolReadsPerStep"> & { blockTimeMs?: number };
  tip?: Pick<TipPools, "pools">;
  /** the ban list (D65): its pools are asked for on every step, so a ban or its lifting shows on the next one */
  bans?: Pick<BanList, "pools">;
  blockLogs?: BlockLogs;
  metrics?: StreamMetrics;
};

/**
 * Keeps the chain's v3 pools tracked, one `step` per shared head update: one stream for every v3
 * fork of the chain. The stream and its poller are replaced together: by the newest canonical
 * checkpoint on start or recovery, otherwise by a snapshot at head — also after any gap longer than
 * the chain's gap threshold, which v3 never replays.
 */
export class V3Workflow {
  private readonly options: V3WorkflowOptions;
  private readonly checkpointEvery: bigint;
  private readonly registry: RegistryPools;
  /** live polled fees for mutable-fee v3 protocols; outlives a replaced stream */
  readonly fees: V3PoolFees;
  private tracked: Tracked | undefined;
  private lastSaved: Readonly<BlockRef> | undefined;
  private stepping = false;
  /** registry pools created but never given a price, so far as the last reads saw */
  private uninitialized = new Set<PoolId>();

  constructor(options: V3WorkflowOptions) {
    const interval = options.config.checkpointIntervalBlocks;
    if (interval === undefined || !Number.isSafeInteger(interval) || interval < 1) throw new Error("Invalid checkpoint interval");
    // refuses a chain without a v3 protocol now, not at the first step
    v3StateEvents(options.config.chain);
    this.options = options;
    this.checkpointEvery = BigInt(interval);
    this.registry = new RegistryPools({ registry: options.registry ?? options.db, copy: options.registry && options.db,
      scope: { chain: options.config.chain, family: "v3" }, tip: options.tip });
    this.fees = new V3PoolFees({ pool: options.pool, config: options.config });
  }

  get stream(): V3Stream | undefined {
    return this.tracked?.stream;
  }

  get poller(): V3Poller | undefined {
    return this.tracked?.poller;
  }

  /** The stream as it stands, saved outside the schedule: on a clean stop, a restart replays from exactly here. */
  checkpointNow(): Readonly<BlockRef> | undefined {
    return this.tracked ? this.save(this.tracked.stream) : undefined;
  }

  /** `whitelist` is the effective set at this update; steps never overlap. `onProcessed` runs right after log replay, before slow admission/reband/fee multicalls. */
  async step(update: HeadUpdate, whitelist: EffectiveWhitelist, onProcessed?: (head: BlockHeader) => Promise<void> | void): Promise<V3StepResult> {
    if (this.stepping) throw new Error("v3 workflow steps must not overlap");
    this.stepping = true;
    try {
      return await this.advance(update, whitelist, onProcessed);
    } finally {
      this.stepping = false;
    }
  }

  private async advance(update: HeadUpdate, whitelist: EffectiveWhitelist, onProcessed?: (head: BlockHeader) => Promise<void> | void): Promise<V3StepResult> {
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
        const due = isCheckpointDue(this.lastSaved, tracked.stream.cursor(), this.checkpointEvery);
        // uninitialized pools are read again only on the steps that save a checkpoint
        const pools = await this.update(tracked, whitelist, due);
        return { kind: "polled", poll, pools, checkpoint: due ? this.save(tracked.stream) : undefined, filling: tracked.batches.filling || undefined };
      }

      // initialized, waiting, retry: the cursor did not move to a new head, so there is nothing to admit at
      default:
        return { kind: "polled", poll };
    }
  }

  private async bootstrap(head: Readonly<BlockRef>, whitelist: EffectiveWhitelist, reason: Start): Promise<V3StepResult> {
    const { db, pool, config } = this.options;
    const restored = await restoreV3Stream({ db, pool, config });
    if (restored.kind !== "restored") return this.snapshot(head, whitelist, reason);

    // Not polled until the next update: this one may be a reorg the restored stream holds no undo history for.
    this.tracked = this.track(restored.stream);
    this.lastSaved = restored.stream.cursor();
    // a checkpoint holds no uninitialized pools: the first update reads them once
    this.uninitialized.clear();
    return { kind: "restored", reason, cursor: this.lastSaved };
  }

  private async snapshot(head: Readonly<BlockRef>, whitelist: EffectiveWhitelist, reason: Start | "gap"): Promise<V3StepResult> {
    const { config } = this.options;
    const next = this.track(createV3Stream({ chain: config.chain, reorgDepth: config.reorgDepth, initial: { cursor: head, states: new Map() } }));
    // Installed only after its pinned read succeeds: a failure keeps the previous stream, and the next step retries at a newer head.
    const pools = await this.update(next, whitelist, true);
    this.tracked = next;
    return { kind: "snapshotted", reason, cursor: next.stream.cursor(), pools, checkpoint: this.save(next.stream) };
  }

  private track(stream: V3Stream): Tracked {
    const { pool, tracker, config, metrics, blockLogs } = this.options;
    return { stream, poller: createV3Poller({ pool, tracker, config, stream, metrics, blockLogs }), batches: new ReadBatches(config.poolReadsPerStep) };
  }

  /** `recheck` reads the pools known to be uninitialized again; otherwise they are left out. */
  private async update(tracked: Tracked, whitelist: EffectiveWhitelist, recheck: boolean): Promise<V3PoolsUpdate> {
    const { pool, config, bans } = this.options;
    const pools = await updateTrackedV3Pools({ registry: this.registry, pool, multicall3: config.multicall3, whitelist, stream: tracked.stream, poller: tracked.poller, batches: tracked.batches,
      uninitialized: recheck ? new Set() : this.uninitialized, banned: bans?.pools(streamIdOf(tracked.stream.scope)) });
    // those a limited step had no room for are still known to be uninitialized: their turn comes at a later recheck
    const { leftOut } = tracked.batches;
    if (recheck) this.uninitialized = new Set([...pools.uninitialized, ...[...this.uninitialized].filter((poolId) => leftOut.has(poolId))]);
    else for (const poolId of pools.uninitialized) this.uninitialized.add(poolId);
    await this.fees.update(tracked.stream.statuses().keys(), () => this.registry.byTokens(whitelist.tokens.keys()), tracked.stream.cursor());
    return pools;
  }

  private save(stream: V3Stream): Readonly<BlockRef> {
    this.lastSaved = saveCheckpoint({ db: this.options.db, stream, encodeState: encodeV3State });
    return this.lastSaved;
  }
}
