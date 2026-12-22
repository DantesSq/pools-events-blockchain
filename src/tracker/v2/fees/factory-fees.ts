import type { Address, ContractFunctionParameters } from "viem";
import type { ChainConfig } from "@/chains/types";
import { AERODROME_FACTORY_ABI } from "@/pools/v2/protocols/aerodrome/abi";
import { CAMELOT_V2_PAIR_ABI } from "@/pools/v2/protocols/camelot/abi";
import { RAMSES_V2_FACTORY_ABI } from "@/pools/v2/protocols/ramses/abi";
import { allV2Venues, type V2Venue } from "@/pools/v2/protocols/registry";
import { solidlyStableOf } from "@/pools/v2/protocols/solidly-stable";
import type { TokenPairPool } from "../../db/repositories/pools";
import type { BlockRef } from "../../discovery/types";
import { multicallAt } from "../../providers/multicall";
import type { RpcPool } from "../../providers/pool";
import type { PoolId } from "../../state/undo-journal";

/** the user's choice, 2026-12-18: a fee is read once a minute, and no fee log is followed */
const FEE_READ_INTERVAL_MS = 60_000;

/** Solidly v2 (Aerodrome) and Solidly v1 (Ramses V2): curve flag + fee in bips out of 10,000. */
export type SolidlyFee = Readonly<{ stable: boolean; feeBps: number }>;
/** Camelot V2: per-pair `stableSwap` curve flag + directional fees out of 100,000 (`token0FeePercent`, `token1FeePercent`). */
export type CamelotFee = Readonly<{ stable: boolean; fee0: number; fee1: number }>;

/** What a pool's record needs that no `Sync` carries. Replaced only when a value changes, so object identity tells a change. */
export type FactoryFee = SolidlyFee | CamelotFee;

type Subject =
  | { kind: "factory-getFee"; factory: Address; stable: boolean }
  | { kind: "factory-pairFee"; factory: Address; stable: boolean }
  | { kind: "pair-camelot" };

const isPolledFee = (kind: V2Venue["protocol"]["fee"]["kind"]): boolean =>
  kind === "factory-getFee" || kind === "factory-pairFee" || kind === "pair-camelot";

function sameFee(a: FactoryFee | undefined, b: FactoryFee): boolean {
  if (!a || a.stable !== b.stable) return false;
  if ("feeBps" in a && "feeBps" in b) return a.feeBps === b.feeBps;
  if ("fee0" in a && "fee0" in b) return a.fee0 === b.fee0 && a.fee1 === b.fee1;
  return false;
}

/**
 * The swap fee (and per-pair curve flag, for Camelot V2) of tracked pools whose fee is polled
 * periodically rather than fixed per fork (`factory-getFee`: Aerodrome, `factory-pairFee`: Ramses
 * V2, `pair-camelot`: Camelot V2). All of them are read once a minute, and a pool that has no fee
 * yet in the cycle that finds it, so a new pool or a restart does not wait the minute. A chain
 * without such a protocol sends nothing.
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
  /** null: a pool whose fee is static, or a Solidly pool whose address matches neither curve of its pair */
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
      .filter(({ protocol, deployment }) => deployment.chain === config.chain && isPolledFee(protocol.fee.kind))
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
      if (!venue) {
        this.subjects.set(poolId, null);
        continue;
      }
      const { kind } = venue.protocol.fee;
      if (kind === "pair-camelot") {
        this.subjects.set(poolId, { kind: "pair-camelot" });
        continue;
      }
      const stable = solidlyStableOf(venue, row.token0, row.token1, poolId);
      if (stable === undefined) {
        this.log.warn(`[fees] ${this.config.chain}: ${poolId} is neither pool of its pair; no fee is read for it`);
        this.subjects.set(poolId, null);
        continue;
      }
      this.subjects.set(poolId, { kind: kind as "factory-getFee" | "factory-pairFee", factory: row.sourceAddress, stable });
    }
  }

  private read(reads: readonly [PoolId, Subject][], at: Readonly<BlockRef>) {
    const contracts: ContractFunctionParameters[] = reads.flatMap(([poolId, subject]): ContractFunctionParameters[] => {
      switch (subject.kind) {
        case "factory-getFee":
          return [{ address: subject.factory, abi: AERODROME_FACTORY_ABI, functionName: "getFee", args: [poolId, subject.stable] }];
        case "factory-pairFee":
          return [{ address: subject.factory, abi: RAMSES_V2_FACTORY_ABI, functionName: "pairFee", args: [poolId] }];
        case "pair-camelot":
          return [
            { address: poolId, abi: CAMELOT_V2_PAIR_ABI, functionName: "stableSwap" },
            { address: poolId, abi: CAMELOT_V2_PAIR_ABI, functionName: "getReserves" },
          ];
      }
    });
    return multicallAt(this.pool, this.config.multicall3, contracts, at);
  }

  private apply(reads: readonly [PoolId, Subject][], answers: readonly { status: string; result?: unknown }[], all: boolean): void {
    if (all) this.failed = new Set();
    let offset = 0;
    for (const [poolId, subject] of reads) {
      let next: FactoryFee | undefined;
      if (subject.kind === "pair-camelot") {
        const stableAnswer = answers[offset]!;
        const reservesAnswer = answers[offset + 1]!;
        offset += 2;
        if (stableAnswer.status === "success" && reservesAnswer.status === "success" && typeof stableAnswer.result === "boolean" && Array.isArray(reservesAnswer.result)) {
          const fee0 = Number(reservesAnswer.result[2]);
          const fee1 = Number(reservesAnswer.result[3]);
          if (Number.isInteger(fee0) && Number.isInteger(fee1) && fee0 >= 0 && fee0 < 100_000 && fee1 >= 0 && fee1 < 100_000) {
            next = { stable: stableAnswer.result, fee0, fee1 };
          }
        }
      } else {
        const answer = answers[offset]!;
        offset += 1;
        // below 10,000 is all the curve takes; the factory answers 0 for a pool it has made free
        if (answer.status === "success" && typeof answer.result === "bigint" && answer.result >= 0n && answer.result < 10_000n) {
          next = { stable: subject.stable, feeBps: Number(answer.result) };
        }
      }

      if (!next) {
        // no fee is safer than the last one: the pool's record is withdrawn until a read gives one
        this.fees.delete(poolId);
        this.failed.add(poolId);
        continue;
      }
      if (!sameFee(this.fees.get(poolId), next)) this.fees.set(poolId, next);
    }
  }
}
