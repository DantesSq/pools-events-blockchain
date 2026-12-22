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
import type { MembershipUpdate } from "../../state/plan-membership";
import type { PollResult } from "../../state/poll";
import { ReadBatches } from "../../state/read-batches";
import { RegistryPools } from "../../state/registry-pools";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import { FactoryFees } from "../fees/factory-fees";
import { trackedTokens, updateTrackedPairs } from "../selection";
import { createV2Poller, createV2Stream, encodeV2State, type V2Poller, type V2Stream } from "../state";
import { restoreV2Stream } from "./restore";

type Tracked = { stream: V2Stream; poller: V2Poller; batches: ReadBatches };
type Start = "start" | "recovery";

export type V2StepResult =
  | { kind: "restored"; reason: Start; cursor: Readonly<BlockRef> }
  | { kind: "snapshotted"; reason: Start | "gap"; cursor: Readonly<BlockRef>; pairs: MembershipUpdate; checkpoint: Readonly<BlockRef> }
  /** `filling`: the stream does not hold every pair yet that it should (`ReadBatches`) */
  | { kind: "polled"; poll: PollResult; pairs?: MembershipUpdate; checkpoint?: Readonly<BlockRef>; filling?: boolean };

export type V2WorkflowOptions = {
  db: TrackerDb;
  /** the registry's file on a chain with `separateRegistry`: the pairs are read from it and copied to `db` (D82) */
  registry?: TrackerDb;
  pool: RpcPool;
  tracker: HeadTracker;
  config: Pick<ChainConfig, "chain" | "reorgDepth" | "getLogs" | "stateGapThresholdBlocks" | "multicall3" | "checkpointIntervalBlocks" | "poolReadsPerStep" | "blockTimeMs">;
  tip?: Pick<TipPools, "pools">;
  /** the ban list (D65): its pairs are asked for on every step, so a ban or its lifting shows on the next one */
  bans?: Pick<BanList, "pools">;
  blockLogs?: BlockLogs;
  metrics?: StreamMetrics;
};

/**
 * Keeps the chain's v2 pairs tracked, one `step` per shared head update. The stream and its poller
 * are replaced together: by the newest canonical checkpoint on start or recovery, otherwise by a
 * snapshot at head — also when a gap is too long to replay.
 */
export class V2Workflow {
  private readonly options: V2WorkflowOptions;
  private readonly checkpointEvery: bigint;
  private readonly registry: RegistryPools;
  /** the fees a record needs beside the stream's state; they outlive a replaced stream */
  readonly fees: FactoryFees;
  private tracked: Tracked | undefined;
  private lastSaved: Readonly<BlockRef> | undefined;
  private stepping = false;

  constructor(options: V2WorkflowOptions) {
    const interval = options.config.checkpointIntervalBlocks;
    if (interval === undefined || !Number.isSafeInteger(interval) || interval < 1) throw new Error("Invalid checkpoint interval");
    this.options = options;
    this.checkpointEvery = BigInt(interval);
    this.registry = new RegistryPools({ registry: options.registry ?? options.db, copy: options.registry && options.db,
      scope: { chain: options.config.chain, family: "v2" }, tip: options.tip });
    this.fees = new FactoryFees({ pool: options.pool, config: options.config });
  }

  get stream(): V2Stream | undefined {
    return this.tracked?.stream;
  }

  get poller(): V2Poller | undefined {
    return this.tracked?.poller;
  }

  /** The stream as it stands, saved outside the schedule: on a clean stop, a restart replays from exactly here. */
  checkpointNow(): Readonly<BlockRef> | undefined {
    return this.tracked ? this.save(this.tracked.stream) : undefined;
  }

  /** `whitelist` is the effective set at this update; steps never overlap. `onProcessed` runs right after log replay, before slow admission/fee multicalls. */
  async step(update: HeadUpdate, whitelist: EffectiveWhitelist, onProcessed?: (head: BlockHeader) => Promise<void> | void): Promise<V2StepResult> {
    if (this.stepping) throw new Error("v2 workflow steps must not overlap");
    this.stepping = true;
    try {
      return await this.advance(update, whitelist, onProcessed);
    } finally {
      this.stepping = false;
    }
  }

  private async advance(update: HeadUpdate, whitelist: EffectiveWhitelist, onProcessed?: (head: BlockHeader) => Promise<void> | void): Promise<V2StepResult> {
    // The head journal itself is lost: no checkpoint or snapshot of this stream can repair that.
    if (update.kind === "recovery-required") throw new Error("Head tracker found no common ancestor; state tracking cannot continue");
    const tracked = this.tracked;
    if (!tracked) return this.bootstrap(update.head, whitelist, "start");

    const poll = await tracked.poller.poll(update);
    if (poll.kind === "snapshot-required") return this.snapshot(update.head, whitelist, "gap");
    if (poll.kind === "recovery-required") {
      this.tracked = undefined;
      return this.bootstrap(update.head, whitelist, "recovery");
    }
    if (poll.kind !== "processed") return { kind: "polled", poll };

    // Publish already-synced state immediately before running slow new-pool snapshots or fee polls.
    if (onProcessed && !tracked.batches.filling) await onProcessed(poll.head);

    const pairs = await this.update(tracked, whitelist);
    const due = isCheckpointDue(this.lastSaved, tracked.stream.cursor(), this.checkpointEvery);
    return { kind: "polled", poll, pairs, checkpoint: due ? this.save(tracked.stream) : undefined, filling: tracked.batches.filling || undefined };
  }

  private async bootstrap(head: Readonly<BlockRef>, whitelist: EffectiveWhitelist, reason: Start): Promise<V2StepResult> {
    const { db, pool, config } = this.options;
    const restored = await restoreV2Stream({ db, pool, config });
    if (restored.kind !== "restored") return this.snapshot(head, whitelist, reason);
    // Not polled until the next update: this one may be a reorg the restored stream holds no undo history for.
    this.tracked = this.track(restored.stream);
    this.lastSaved = restored.stream.cursor();
    return { kind: "restored", reason, cursor: this.lastSaved };
  }

  private async snapshot(head: Readonly<BlockRef>, whitelist: EffectiveWhitelist, reason: Start | "gap"): Promise<V2StepResult> {
    const { config } = this.options;
    const next = this.track(createV2Stream({ chain: config.chain, reorgDepth: config.reorgDepth, initial: { cursor: head, states: new Map() } }));
    // Installed only after its pinned read succeeds: a failure keeps the previous stream, and the next step retries at a newer head.
    const pairs = await this.update(next, whitelist);
    this.tracked = next;
    return { kind: "snapshotted", reason, cursor: next.stream.cursor(), pairs, checkpoint: this.save(next.stream) };
  }

  private track(stream: V2Stream): Tracked {
    const { pool, tracker, config, metrics, blockLogs } = this.options;
    return { stream, poller: createV2Poller({ pool, tracker, config, stream, metrics, blockLogs }), batches: new ReadBatches(config.poolReadsPerStep) };
  }

  private async update({ stream, poller, batches }: Tracked, whitelist: EffectiveWhitelist): Promise<MembershipUpdate> {
    const { pool, config, bans } = this.options;
    const pairs = await updateTrackedPairs({ registry: this.registry, pool, config, whitelist, stream, poller, batches, banned: bans?.pools(streamIdOf(stream.scope)) });
    await this.fees.update(stream.statuses().keys(), () => this.registry.byTokens(trackedTokens(whitelist)), stream.cursor());
    return pairs;
  }

  private save(stream: V2Stream): Readonly<BlockRef> {
    this.lastSaved = saveCheckpoint({ db: this.options.db, stream, encodeState: encodeV2State });
    return this.lastSaved;
  }
}
