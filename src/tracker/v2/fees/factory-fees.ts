import type { Address } from "viem";
import type { ChainConfig } from "@/chains/types";
import { AERODROME_FACTORY_ABI } from "@/pools/v2/protocols/aerodrome/abi";
import { allV2Venues, type V2Venue } from "@/pools/v2/protocols/registry";
import { solidlyStableOf } from "@/pools/v2/protocols/solidly-stable";
import type { TokenPairPool } from "../../db/repositories/pools";
import type { BlockRef } from "../../discovery/types";
import { multicallAt } from "../../providers/multicall";
import type { RpcPool } from "../../providers/pool";
import type { PoolId } from "../../state/undo-journal";

/** the user's choice, 2026-12-18: a fee is read once a minute, and no fee log is followed */
const FEE_READ_INTERVAL_MS = 60_000;

/** What a pool's record needs that no `Sync` carries. The object is replaced only when a value changes, so its identity tells a change. */
export type FactoryFee = Readonly<{ stable: boolean; feeBps: number }>;

type Subject = { factory: Address; stable: boolean };

/**
 * The swap fee of the tracked pools whose factory sets it per pool (`V2FeeSource` `factory-getFee`:
 * Aerodrome). All of them are read once a minute, and a pool that has no fee yet in the cycle that
 * finds it, so a new pool or a restart does not wait for the minute. A chain without such a
 * protocol sends nothing.
 *
 * A fee is as of the block it was read at. A reorg below that block is not followed: a fee would
 * have to change in the lost blocks, and the next read is at most a minute away.
 */
export class FactoryFees {
  private readonly pool: RpcPool;
  private readonly config: Pick<ChainConfig, "chain" | "multicall3">;
  private readonly log: Pick<Console, "warn">;
  private readonly every: bigint;
  private readonly venues: ReadonlyMap<string, V2Venue>;
  /** null: a pool whose fee is not the factory's to tell, or whose address is neither of its pair's two */
  private readonly subjects = new Map<PoolId, Subject | null>();
  private readonly fees = new Map<PoolId, FactoryFee>();
  /** asked in vain since the last read of all: not asked again before the next one */
  private failed = new Set<PoolId>();
  private readAt: bigint | undefined;

  constructor(options: { pool: RpcPool; config: Pick<ChainConfig, "chain" | "multicall3" | "blockTimeMs">; log?: Pick<Console, "warn"> }) {
    const { pool, config, log = console } = options;
    this.pool = pool;
    this.config = config;
    this.log = log;
    this.every = BigInt(Math.max(1, Math.round(FEE_READ_INTERVAL_MS / config.blockTimeMs)));
    this.venues = new Map(allV2Venues()
      .filter(({ protocol, deployment }) => deployment.chain === config.chain && protocol.fee.kind === "factory-getFee")
      .map((venue) => [venue.protocol.id, venue]));
  }

  get(poolId: PoolId): FactoryFee | undefined {
    return this.fees.get(poolId);
  }

  /**
   * `tracked` are the pools the stream holds at `at`, its cursor; `registry` gives their rows and is
   * asked only when one of them is new here. Never throws: a read that fails keeps the fees it had
   * and is made again on the next call.
   */
  async update(tracked: Iterable<PoolId>, registry: () => readonly TokenPairPool[], at: Readonly<BlockRef>): Promise<void> {
    if (this.venues.size === 0) return;
    const held = new Set(tracked);
    for (const poolId of this.subjects.keys()) {
      if (!held.has(poolId)) this.forget(poolId);
    }
    this.classify([...held].filter((poolId) => !this.subjects.has(poolId)), registry);

    const due = this.readAt === undefined || at.number - this.readAt >= this.every || at.number < this.readAt;
    const reads: [PoolId, Subject][] = [];
    for (const [poolId, subject] of this.subjects) {
      if (subject && (due || (!this.fees.has(poolId) && !this.failed.has(poolId)))) reads.push([poolId, subject]);
    }
    if (reads.length > 0) {
      try {
        this.apply(reads, await this.read(reads, at), due);
      } catch (error) {
        this.log.warn(`[fees] ${this.config.chain}: ${reads.length} fees not read at ${at.number}, read again next cycle: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    if (due) this.readAt = at.number;
  }

  private forget(poolId: PoolId): void {
    this.subjects.delete(poolId);
    this.fees.delete(poolId);
    this.failed.delete(poolId);
  }

  /** A pool the registry does not give yet stays unknown and is asked for again. */
  private classify(unknown: readonly PoolId[], registry: () => readonly TokenPairPool[]): void {
    if (unknown.length === 0) return;
    const rows = new Map(registry().map((row) => [row.poolId, row]));
    for (const poolId of unknown) {
      const row = rows.get(poolId);
      if (!row) continue;
      const venue = this.venues.get(row.protocol);
      const stable = venue && solidlyStableOf(venue, row.token0, row.token1, poolId);
      if (venue && stable === undefined) this.log.warn(`[fees] ${this.config.chain}: ${poolId} is neither pool of its pair; no fee is read for it`);
      this.subjects.set(poolId, stable === undefined ? null : { factory: row.sourceAddress, stable });
    }
  }

  private read(reads: readonly [PoolId, Subject][], at: Readonly<BlockRef>) {
    return multicallAt(this.pool, this.config.multicall3, reads.map(([poolId, { factory, stable }]) =>
      ({ address: factory, abi: AERODROME_FACTORY_ABI, functionName: "getFee", args: [poolId, stable] } as const)), at);
  }

  private apply(reads: readonly [PoolId, Subject][], answers: Awaited<ReturnType<FactoryFees["read"]>>, all: boolean): void {
    if (all) this.failed = new Set();
    for (const [index, [poolId, { stable }]] of reads.entries()) {
      const answer = answers[index]!;
      // below 10,000 is all the curve takes; the factory answers 0 for a pool it has made free
      if (answer.status !== "success" || answer.result >= 10_000n) {
        // no fee is safer than the last one: the pool's record is withdrawn until a read gives one
        this.fees.delete(poolId);
        this.failed.add(poolId);
        continue;
      }
      const feeBps = Number(answer.result);
      if (this.fees.get(poolId)?.feeBps !== feeBps) this.fees.set(poolId, { stable, feeBps });
    }
  }
}
