import type { ContractFunctionParameters } from "viem";
import type { ChainConfig } from "@/chains/types";
import { allV3Venues, type V3Venue } from "@/pools/v3/protocols/registry";
import type { TokenPairPool } from "../../db/repositories/pools";
import type { BlockRef } from "../../discovery/types";
import { multicallAt } from "../../providers/multicall";
import type { RpcPool } from "../../providers/pool";
import type { PoolId } from "../../state/undo-journal";
import { feeOf, V3_FEE_READ_ABI } from "./fee-answer";
import { hasMovingFees, MovingFees } from "./moving-fees";

/** Polled once a minute, mirroring v2's `FactoryFees` (D71). */
const FEE_READ_INTERVAL_MS = 60_000;

/** Live fee in hundredths of a bip (out of 1,000,000). Replaced only when it changes so object identity signals a change. */
export type V3PoolFee = Readonly<{ fee: number }>;

type Subject = { method: "fee" | "currentFee" };

/**
 * Polls the live swap fee of tracked v3 pools whose protocol has `feeMutability: "mutable"`
 * (Ramses V2 CL via `currentFee()`, Ramses V3 CL via `fee()`). Immutable v3 forks (Uniswap,
 * SushiSwap, PancakeSwap) are skipped with zero RPC calls. The pools of a fork that declares
 * `movingFees` (Slipstream) are handed to `MovingFees`, which reads them on its own schedule.
 *
 * A pool whose fee read fails or returns a fee at or above D60's 50% cap has its entry removed so
 * the publisher withdraws its Redis record until a later sweep reads a valid fee.
 */
export class V3PoolFees {
  private readonly pool: RpcPool;
  private readonly config: Pick<ChainConfig, "chain" | "multicall3">;
  private readonly log: Pick<Console, "warn">;
  private readonly every: bigint;
  /** keyed by lowercased factory address */
  private readonly venues: ReadonlyMap<string, V3Venue>;
  /** null: a pool of an immutable v3 fork, or one that `moving` holds */
  private readonly subjects = new Map<PoolId, Subject | null>();
  private readonly moving: MovingFees;
  private readonly fees = new Map<PoolId, V3PoolFee>();
  private failed = new Set<PoolId>();
  private readAt: bigint | undefined;

  constructor(options: {
    pool: RpcPool;
    config: Pick<ChainConfig, "chain" | "multicall3"> & { blockTimeMs?: number };
    log?: Pick<Console, "warn">;
  }) {
    const { pool, config, log = console } = options;
    this.pool = pool;
    this.config = config;
    this.log = log;
    const blockTimeMs = config.blockTimeMs ?? 12_000;
    this.every = BigInt(Math.max(1, Math.round(FEE_READ_INTERVAL_MS / blockTimeMs)));
    this.venues = new Map(
      allV3Venues()
        .filter(({ protocol, deployment }) => deployment.chain === config.chain && protocol.feeMutability === "mutable")
        .map((venue) => [venue.deployment.factory.toLowerCase(), venue]),
    );
    this.moving = new MovingFees({ pool, config, every: this.every, log });
  }

  get(poolId: PoolId): V3PoolFee | undefined {
    return this.fees.get(poolId) ?? this.moving.get(poolId);
  }

  async update(tracked: Iterable<PoolId>, registry: () => readonly TokenPairPool[], at: Readonly<BlockRef>): Promise<void> {
    if (this.venues.size === 0) return;
    const held = new Set(tracked);
    for (const poolId of this.subjects.keys()) {
      if (!held.has(poolId)) this.forget(poolId);
    }
    this.classify([...held].filter((poolId) => !this.subjects.has(poolId)), registry);
    await this.sweep(at);
    await this.moving.update(at);
  }

  private async sweep(at: Readonly<BlockRef>): Promise<void> {
    const due = this.readAt === undefined || at.number - this.readAt >= this.every || at.number < this.readAt;
    const reads: [PoolId, Subject][] = [];
    for (const [poolId, subject] of this.subjects) {
      if (subject && (due || (!this.fees.has(poolId) && !this.failed.has(poolId)))) reads.push([poolId, subject]);
    }
    if (reads.length > 0) {
      try {
        this.apply(reads, await this.read(reads, at), due);
      } catch (error) {
        this.log.warn(
          `[v3-fees] ${this.config.chain}: ${reads.length} fees not read at ${at.number}, read again next cycle: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
    }
    if (due) this.readAt = at.number;
  }

  private forget(poolId: PoolId): void {
    this.subjects.delete(poolId);
    this.fees.delete(poolId);
    this.failed.delete(poolId);
    this.moving.forget(poolId);
  }

  private classify(unknown: readonly PoolId[], registry: () => readonly TokenPairPool[]): void {
    if (unknown.length === 0) return;
    const rows = new Map(registry().map((row) => [row.poolId, row]));
    for (const poolId of unknown) {
      const row = rows.get(poolId);
      if (!row) continue;
      const venue = this.venues.get(row.sourceAddress.toLowerCase());
      if (venue && hasMovingFees(venue)) {
        this.moving.add(poolId, venue);
        this.subjects.set(poolId, null);
        continue;
      }
      this.subjects.set(poolId, venue ? { method: venue.protocol.feeReadMethod ?? "fee" } : null);
    }
  }

  private read(reads: readonly [PoolId, Subject][], at: Readonly<BlockRef>) {
    const contracts: ContractFunctionParameters[] = reads.map(([poolId, { method }]) => ({
      address: poolId,
      abi: V3_FEE_READ_ABI,
      functionName: method,
    }));
    return multicallAt(this.pool, this.config.multicall3, contracts, at);
  }

  private apply(reads: readonly [PoolId, Subject][], answers: readonly { status: string; result?: unknown }[], all: boolean): void {
    if (all) this.failed = new Set();
    for (let i = 0; i < reads.length; i++) {
      const [poolId] = reads[i]!;
      const fee = feeOf(answers[i]!);
      if (fee === undefined) {
        this.fees.delete(poolId);
        this.failed.add(poolId);
        continue;
      }
      if (this.fees.get(poolId)?.fee !== fee) this.fees.set(poolId, { fee });
    }
  }
}
