import type { UnionOmit } from "viem";
import type { ChainConfig } from "@/chains/types";
import type { BlockRef } from "../discovery/types";
import type { BlockLogs } from "../logs/block-logs";
import { canonicalHeader, checkPin } from "../logs/canonical";
import type { LogRangeRequest } from "../logs/get-logs";
import type { HeadTracker } from "../logs/head-tracker";
import type { BlockInterval } from "../logs/intervals";
import { JournalLogSource } from "../logs/journal-source";
import type { BlockHeader, HeadUpdate } from "../logs/types";
import type { StreamMetrics } from "../metrics/collector";
import { RpcError } from "../providers/errors";
import type { RpcPool } from "../providers/pool";
import { readPageWitnesses } from "./page-witnesses";
import { PageValidationError } from "./prepare-page";
import { StreamFreshness, type StateStatus } from "./status";
import type { StateStream } from "./stream";
import type { PoolStatus, StreamScope } from "./types";
import type { PoolId } from "./undo-journal";

type RecoveryReason = "no-common-ancestor" | "cursor-mismatch" | "outside-retention" | "missing-witness" | "hash-mismatch";
type RecoveryRequired = { kind: "recovery-required"; reason: RecoveryReason; cursor: Readonly<BlockRef> };

export type StateGap = Readonly<{
  scope: Readonly<StreamScope>;
  cursor: Readonly<BlockRef>;
  head: Readonly<BlockRef>;
  range: Readonly<BlockInterval>;
}>;
export type GapAction = "replay" | "resnapshot";
type SnapshotRequired = Readonly<StateGap & { kind: "snapshot-required" }>;
type Progress = { pages: number; appliedLogs: number; removedBlocks: bigint; resyncing: number };

export type PollResult =
  | RecoveryRequired
  | SnapshotRequired
  | { kind: "initialized"; head: BlockHeader; cursor: Readonly<BlockRef> }
  | { kind: "waiting"; reason: "admit-pending"; head: undefined; cursor: Readonly<BlockRef> }
  | { kind: "waiting"; reason: "behind" | "pending-confirmation" | "head-behind-cursor"; head: BlockHeader; cursor: Readonly<BlockRef> }
  | ({ kind: "processed"; head: BlockHeader; cursor: Readonly<BlockRef> } & Progress)
  | ({ kind: "retry"; reason: "head-moved"; cursor: Readonly<BlockRef>; error: unknown } & Progress);

export type StatePollerOptions<State extends object, Event> = {
  pool: RpcPool;
  tracker: HeadTracker;
  config: Pick<ChainConfig, "chain" | "getLogs" | "reorgDepth" | "stateGapThresholdBlocks">;
  stream: StateStream<State, Event>;
  request: UnionOmit<LogRangeRequest, "fromBlock" | "toBlock">;
  onGap?: (gap: StateGap) => GapAction | Promise<GapAction>;
  metrics?: StreamMetrics;
  blockLogs?: BlockLogs;
};

/**
 * Own mutation of one state stream; callers must not mutate that stream separately. The head
 * tracker is shared by every stream of the chain: the runner polls it once per cycle and hands
 * the same `HeadUpdate` to each poller, or a poller polls it itself when called without one.
 * Checkpoint recovery or resnapshotting replaces the stream and poller together.
 * Gap policies only choose an action; they must not mutate the stream or await another poll.
 */
export class StatePoller<State extends object, Event> {
  private readonly pool: RpcPool;
  private readonly tracker: HeadTracker;
  private readonly stream: StateStream<State, Event>;
  private readonly request: UnionOmit<LogRangeRequest, "fromBlock" | "toBlock">;
  private readonly onGap: StatePollerOptions<State, Event>["onGap"];
  private readonly metrics: StreamMetrics | undefined;
  private readonly gapThreshold: bigint;
  private readonly reorgDepth: number;
  private readonly source: JournalLogSource;
  private readonly freshness = new StreamFreshness();
  private blocked: RecoveryRequired | SnapshotRequired | undefined;
  private pending: Promise<PollResult> | undefined;
  private admitting: Promise<unknown> | undefined;

  constructor(options: StatePollerOptions<State, Event>) {
    const { pool, tracker, config, stream } = options;
    if (stream.scope.chain !== config.chain || tracker.chain !== config.chain) throw new Error("State stream, head tracker and poller chains differ");
    if (!Number.isSafeInteger(config.stateGapThresholdBlocks) || config.stateGapThresholdBlocks < 0) {
      throw new Error("Invalid state gap threshold");
    }
    if (!Number.isSafeInteger(config.reorgDepth) || config.reorgDepth < 1 || config.reorgDepth >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Invalid reorg depth");
    }
    this.pool = pool;
    this.tracker = tracker;
    this.stream = stream;
    this.request = structuredClone(options.request);
    this.onGap = options.onGap;
    this.metrics = options.metrics;
    this.gapThreshold = BigInt(config.stateGapThresholdBlocks);
    this.reorgDepth = config.reorgDepth;
    this.source = new JournalLogSource({ pool, config, tracker, blockLogs: options.blockLogs });
  }

  status(): StateStatus {
    return this.freshness.read();
  }

  poolStatus(poolId: PoolId): PoolStatus | undefined {
    const tracked = this.stream.getStatus(poolId);
    if (tracked === undefined || tracked === "resyncing") return tracked;
    return this.freshness.read().stale ? "stale" : "synced";
  }

  statuses(): ReadonlyMap<PoolId, PoolStatus> {
    const stale = this.freshness.read().stale;
    return new Map([...this.stream.statuses()].map(([poolId, tracked]) => [poolId, tracked === "resyncing" || !stale ? tracked : "stale"]));
  }

  /**
   * Reads snapshots pinned to the current cursor and admits them in one batch. Polls are refused
   * while `read` runs, so the cursor cannot move under the batch; `read` must pin every RPC to `at`.
   */
  async admit(read: (at: Readonly<BlockRef>) => Promise<Iterable<readonly [PoolId, State]>>) {
    if (this.blocked) throw new Error(`State stream is blocked: ${this.blocked.kind}`);
    while (this.pending || this.admitting) await (this.pending ?? this.admitting)!.catch(() => {});
    const operation = this.readAndAdmit(read);
    this.admitting = operation;
    try {
      return await operation;
    } finally {
      this.admitting = undefined;
    }
  }

  poll(shared?: HeadUpdate): Promise<PollResult> {
    if (this.pending) return this.pending;
    const operation = this.pollOnce(shared);
    this.pending = operation;
    void operation.then(
      () => { this.pending = undefined; },
      () => { this.pending = undefined; }
    );
    return operation;
  }

  private async readAndAdmit(read: (at: Readonly<BlockRef>) => Promise<Iterable<readonly [PoolId, State]>>) {
    const at = this.stream.cursor();
    // no journal: the snapshot reads are pinned to this block's number
    await checkPin(this.pool, at);
    const entries = await read(at);
    return this.stream.admit(entries, at);
  }

  private async pollOnce(shared?: HeadUpdate): Promise<PollResult> {
    if (this.blocked) return this.blocked;
    if (this.admitting) {
      // the cursor is held for a snapshot batch; advancing it would strand the batch
      return { kind: "waiting", reason: "admit-pending", head: undefined, cursor: this.stream.cursor() };
    }
    this.metrics?.poll();
    this.freshness.markStale("checking-head");
    this.metrics?.state(this.stream.cursor(), this.freshness.read());
    const progress: Progress = { pages: 0, appliedLogs: 0, removedBlocks: 0n, resyncing: 0 };
    try {
      const update = shared ?? await this.tracker.poll();
      this.metrics?.head(update);
      if (update.kind === "recovery-required") return this.requireRecovery(update.reason);
      if (update.kind === "initialized") {
        this.freshness.markStale("initializing");
        return { kind: "initialized", head: update.head, cursor: this.stream.cursor() };
      }
      if (update.kind === "behind" || update.kind === "pending-confirmation") {
        this.freshness.markStale(update.kind);
        return { kind: "waiting", reason: update.kind, head: update.head, cursor: this.stream.cursor() };
      }
      if (update.kind === "reorg") {
        this.freshness.markStale("reorg");
        const result = this.handleReorg(update);
        if ("kind" in result) return result;
        progress.removedBlocks = result.removedBlocks;
        progress.resyncing = result.resyncing;
      }
      const head = update.head;
      if (this.stream.cursor().number > head.number) {
        this.freshness.markStale("head-behind-cursor");
        return { kind: "waiting", reason: "head-behind-cursor", head, cursor: this.stream.cursor() };
      }
      const cursor = this.stream.cursor();
      const canonical = await canonicalHeader(this.pool, cursor.number, this.tracker.headers());
      if (canonical.hash.toLowerCase() !== cursor.hash.toLowerCase()) return this.requireRecovery("cursor-mismatch");
      if (this.stream.cursor().number < head.number) {
        this.freshness.markStale("catching-up");
        this.metrics?.state(this.stream.cursor(), this.freshness.read());
        const snapshot = await this.handleGap(head);
        if (snapshot) return snapshot;
        await this.applyPages(head, progress);
      }
      this.freshness.markFresh(this.stream.cursor(), head);
      return { kind: "processed", head, cursor: this.stream.cursor(), ...progress };
    } catch (error) {
      this.metrics?.error(error);
      if (isHeadMovement(error)) {
        this.freshness.markStale("head-moved");
        // Earlier pages stay committed; the next call re-polls before resuming at cursor + 1.
        return { kind: "retry", reason: "head-moved", cursor: this.stream.cursor(), ...progress, error };
      }
      this.freshness.markStale("error");
      throw error;
    } finally {
      this.metrics?.state(this.stream.cursor(), this.freshness.read());
    }
  }

  private requireRecovery(reason: RecoveryReason): RecoveryRequired {
    this.freshness.markStale("recovery-required");
    const blocked: RecoveryRequired = Object.freeze({ kind: "recovery-required" as const, reason, cursor: this.stream.cursor() });
    this.blocked = blocked;
    return blocked;
  }

  private async handleGap(head: BlockHeader): Promise<SnapshotRequired | undefined> {
    const onGap = this.onGap;
    const cursor = this.stream.cursor();
    if (!onGap || head.number - cursor.number <= this.gapThreshold) return;
    const gap: StateGap = Object.freeze({
      scope: this.stream.scope, cursor, head,
      range: Object.freeze({ from: cursor.number + 1n, to: head.number }),
    });
    const action = await onGap(gap);
    if (action !== "replay" && action !== "resnapshot") throw new Error("Invalid state gap action");
    // A policy may await external work; verify its pinned head again before acting on its answer.
    await checkPin(this.pool, head);
    if (action === "replay") return;
    this.freshness.markStale("snapshot-required");
    const blocked: SnapshotRequired = Object.freeze({ kind: "snapshot-required" as const, ...gap });
    this.blocked = blocked;
    return blocked;
  }

  private handleReorg(update: Extract<HeadUpdate, { kind: "reorg" }>): RecoveryRequired | { removedBlocks: bigint; resyncing: number } {
    // A catching-up stream may not have reached any removed block yet.
    if (this.stream.cursor().number <= update.ancestor.number) return { removedBlocks: 0n, resyncing: 0 };
    const result = this.stream.rollback(update.ancestor);
    if (result.kind === "recovery-required") return this.requireRecovery(result.reason);
    if (result.kind === "unchanged") return { removedBlocks: 0n, resyncing: 0 };
    return { removedBlocks: result.removedBlocks, resyncing: result.resyncing.length };
  }

  private async applyPages(head: BlockHeader, progress: Progress): Promise<void> {
    let next = this.stream.cursor().number + 1n;
    while (next <= head.number) {
      const page = await this.source.page({ ...this.request, fromBlock: next, toBlock: head.number });
      const witnesses = await readPageWitnesses({ pool: this.pool, reorgDepth: this.reorgDepth, page,
        cursor: this.stream.cursor(), journal: this.tracker.headers(), head });
      // A page read by hash is that block's logs or an error. A range page is pinned to block
      // numbers: check its end on the chain, then the poll's chosen branch.
      if (page.blockHash !== witnesses.end.hash) {
        await checkPin(this.pool, witnesses.end);
        if (witnesses.end.number !== head.number) await checkPin(this.pool, head);
      }
      const result = this.stream.applyPage(page, witnesses.end, witnesses.headers);
      progress.pages++;
      progress.appliedLogs += result.appliedLogs;
      this.metrics?.page(page.logs.length, result.appliedLogs);
      this.metrics?.state(this.stream.cursor(), this.freshness.read());
      next = page.to + 1n;
    }
  }
}

function isHeadMovement(error: unknown): boolean {
  return error instanceof RpcError && error.kind === "head-moved" ||
    error instanceof PageValidationError && error.reason === "journal-mismatch";
}
