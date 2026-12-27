import type { ContractFunctionParameters } from "viem";
import type { ChainConfig } from "@/chains/types";
import type { V3FeeKind, V3MovingFees, V3Protocol, V3Venue } from "@/pools/v3/protocols/protocol";
import type { BlockRef } from "../../discovery/types";
import { multicallAt } from "../../providers/multicall";
import type { RpcPool } from "../../providers/pool";
import type { PoolId } from "../../state/undo-journal";
import { feeOf, V3_FEE_READ_ABI } from "./fee-answer";
import type { V3PoolFee } from "./pool-fees";

/**
 * One `eth_call` of fee reads is planned to stay under this. sentio answers a call of up to 10M gas
 * (`chains/base.ts`), the lowest limit measured on a state endpoint; the rest is left free because
 * a Slipstream `fee()` short of gas may answer its base fee instead of failing.
 */
const PAGE_GAS = 6_000_000;

/**
 * At most this many requests a cycle. More pools than they hold are read in turn, oldest read
 * first: at a start, when no pool's kind is known yet, and for a venue whose pools all count as
 * moving because its fee module was replaced.
 */
const MAX_PAGES_PER_UPDATE = 3;

export type MovingFeeVenue = V3Venue & { protocol: V3Protocol & { movingFees: V3MovingFees } };

export function hasMovingFees(venue: V3Venue): venue is MovingFeeVenue {
  return venue.protocol.movingFees !== undefined;
}

type Entry = {
  venue: MovingFeeVenue;
  /** `undefined` until its kind is read, and read as moving until then */
  kind: V3FeeKind | undefined;
  /** the block its fee was last asked at and answered, with a usable fee or not */
  feeAt: bigint | undefined;
  kindAt: bigint | undefined;
  /** what its kind was last read from, kept to judge it again the moment its venue answers differently */
  kindAnswers: readonly unknown[] | undefined;
};

/** `kindCalls` is empty in a read that asks the fee alone */
type Read = { poolId: PoolId; entry: Entry; kindCalls: readonly ContractFunctionParameters[] };
type Page = { venues: MovingFeeVenue[]; reads: Read[]; gas: number };
type Answer = { status: string; result?: unknown };

/**
 * The fees of the pools whose fork declares `movingFees`. A moving pool's fee is read every cycle.
 * A steady pool's fee, and every pool's kind, is read again once it is a minute old, as many a
 * cycle as fit beside the moving ones in one request.
 *
 * A pool whose fee read fails, or gives a fee at or over D60's cap, has no fee here, so the
 * publisher withdraws its record until a later read gives one. Nor has a pool its fork calls
 * withheld, whose kind is asked again each minute.
 */
export class MovingFees {
  private readonly pool: RpcPool;
  private readonly config: Pick<ChainConfig, "chain" | "multicall3">;
  private readonly log: Pick<Console, "warn">;
  private readonly every: bigint;
  private readonly entries = new Map<PoolId, Entry>();
  private readonly fees = new Map<PoolId, V3PoolFee>();
  /** the venues last seen not to be what their fork describes, so that each change is logged once */
  private readonly strange = new Set<MovingFeeVenue>();
  private readonly withheld = new Map<MovingFeeVenue, number>();
  private readonly venueAnswers = new Map<MovingFeeVenue, string>();

  constructor(options: { pool: RpcPool; config: Pick<ChainConfig, "chain" | "multicall3">; every: bigint; log: Pick<Console, "warn"> }) {
    this.pool = options.pool;
    this.config = options.config;
    this.every = options.every;
    this.log = options.log;
  }

  get(poolId: PoolId): V3PoolFee | undefined {
    return this.fees.get(poolId);
  }

  add(poolId: PoolId, venue: MovingFeeVenue): void {
    if (!this.entries.has(poolId)) this.entries.set(poolId, { venue, kind: undefined, feeAt: undefined, kindAt: undefined, kindAnswers: undefined });
  }

  forget(poolId: PoolId): void {
    this.entries.delete(poolId);
    this.fees.delete(poolId);
  }

  async update(at: Readonly<BlockRef>): Promise<void> {
    for (const page of this.plan(at)) {
      try {
        this.apply(page, await multicallAt(this.pool, this.config.multicall3, pageCalls(page), at), at);
      } catch (error) {
        this.log.warn(
          `[v3-fees] ${this.config.chain}: ${page.reads.length} moving fees not read at ${at.number}, read again next cycle: ${error instanceof Error ? error.message : String(error)}`,
        );
        break;
      }
    }
    this.noteWithheld(at);
  }

  private plan(at: Readonly<BlockRef>): Page[] {
    const moving: Read[] = [];
    const steady: Read[] = [];
    for (const [poolId, entry] of this.entries) {
      const { protocol, deployment } = entry.venue;
      const askKind = isDue(entry.kindAt, at.number, this.every);
      const read = { poolId, entry, kindCalls: askKind ? protocol.movingFees.poolCalls(deployment, poolId) : [] };
      if (entry.kind === undefined || entry.kind === "moving") moving.push(read);
      // a withheld pool waits with the steady ones for its kind to be asked again
      else if (askKind) steady.push(read);
    }
    moving.sort(oldestFeeFirst);
    steady.sort(oldestFeeFirst);

    const pages: Page[] = [];
    for (const read of moving) {
      if (!placeRead(pages, read, MAX_PAGES_PER_UPDATE)) break;
    }
    // the steady ones take what the last page has left, or one page when nothing moves
    const steadyLimit = Math.max(pages.length, 1);
    for (const read of steady) {
      if (!placeRead(pages, read, steadyLimit)) break;
    }
    return pages;
  }

  private apply(page: Page, answers: readonly Answer[], at: Readonly<BlockRef>): void {
    let next = 0;
    const byVenue = new Map<MovingFeeVenue, unknown[]>();
    for (const venue of page.venues) {
      const { movingFees } = venue.protocol;
      const count = movingFees.venueCalls(venue.deployment).length;
      const mine = answers.slice(next, next + count).map(resultOf);
      next += count;
      byVenue.set(venue, mine);
      this.note(venue, movingFees.describes(venue.deployment, mine), at);
      this.renewKinds(venue, mine);
    }
    for (const { poolId, entry, kindCalls } of page.reads) {
      const read = feeOf(answers[next++]!);
      entry.feeAt = at.number;
      if (kindCalls.length > 0) {
        const { venue } = entry;
        entry.kindAnswers = answers.slice(next, next + kindCalls.length).map(resultOf);
        next += kindCalls.length;
        entry.kind = venue.protocol.movingFees.kind(venue.deployment, byVenue.get(venue)!, entry.kindAnswers);
        entry.kindAt = at.number;
      }
      const fee = entry.kind === "withheld" ? undefined : read;
      if (fee === undefined) this.fees.delete(poolId);
      else if (this.fees.get(poolId)?.fee !== fee) this.fees.set(poolId, { fee });
    }
  }

  /**
   * A venue that answers differently (a default, a tax switched on) may have changed every pool's
   * kind. Each is judged again at once from what it last answered, so a pool that is now withheld
   * loses its fee in this cycle, and is asked again at the next instead of a minute later.
   */
  private renewKinds(venue: MovingFeeVenue, answers: readonly unknown[]): void {
    const now = answers.map(String).join();
    const before = this.venueAnswers.get(venue);
    this.venueAnswers.set(venue, now);
    if (before === undefined || before === now) return;
    for (const [poolId, entry] of this.entries) {
      if (entry.venue !== venue) continue;
      entry.kindAt = undefined;
      if (!entry.kindAnswers) continue;
      entry.kind = venue.protocol.movingFees.kind(venue.deployment, answers, entry.kindAnswers);
      if (entry.kind === "withheld") this.fees.delete(poolId);
    }
  }

  /** One line when the number of a venue's withheld pools changes: their records leave Redis with no other trace. */
  private noteWithheld(at: Readonly<BlockRef>): void {
    const counts = new Map<MovingFeeVenue, number>();
    for (const { venue, kind } of this.entries.values()) {
      counts.set(venue, (counts.get(venue) ?? 0) + (kind === "withheld" ? 1 : 0));
    }
    for (const [venue, count] of counts) {
      if (count === (this.withheld.get(venue) ?? 0)) continue;
      this.withheld.set(venue, count);
      this.log.warn(
        `[v3-fees] ${this.config.chain}: ${venue.protocol.id} ${venue.deployment.factory} has ${count} pools withheld at ${at.number}: a swap in them pays what their fee read does not answer`,
      );
    }
  }

  private note(venue: MovingFeeVenue, described: boolean, at: Readonly<BlockRef>): void {
    if (described) {
      this.strange.delete(venue);
      return;
    }
    if (this.strange.has(venue)) return;
    this.strange.add(venue);
    this.log.warn(
      `[v3-fees] ${this.config.chain}: ${venue.protocol.id} ${venue.deployment.factory} did not answer as its fee source is described at ${at.number}; its pools' fees are read as moving, in turn, or withheld`,
    );
  }
}

function isDue(last: bigint | undefined, now: bigint, every: bigint): boolean {
  // the last clause is a cursor that went back over a reorg
  return last === undefined || now - last >= every || now < last;
}

function oldestFeeFirst(a: Read, b: Read): number {
  const x = a.entry.feeAt ?? -1n;
  const y = b.entry.feeAt ?? -1n;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Puts the read in the last page, or in a new one while `maxPages` allows. False: it has to wait. */
function placeRead(pages: Page[], read: Read, maxPages: number): boolean {
  const { venue, kind } = read.entry;
  const gas = venue.protocol.movingFees.gas(venue.deployment);
  const readGas = (kind === "steady" ? gas.steadyFee : gas.movingFee) + read.kindCalls.length * gas.poolCall;
  const venueGas = venue.protocol.movingFees.venueCalls(venue.deployment).length * gas.poolCall;

  let page = pages[pages.length - 1];
  if (!page || page.gas + readGas + (page.venues.includes(venue) ? 0 : venueGas) > PAGE_GAS) {
    if (pages.length >= maxPages) return false;
    page = { venues: [], reads: [], gas: 0 };
    pages.push(page);
  }
  if (!page.venues.includes(venue)) {
    page.venues.push(venue);
    page.gas += venueGas;
  }
  page.reads.push(read);
  page.gas += readGas;
  return true;
}

/** The venues' calls first, then each pool's fee and, where asked, its kind: `apply` reads them back in this order. */
function pageCalls(page: Page): ContractFunctionParameters[] {
  const calls: ContractFunctionParameters[] = [];
  for (const venue of page.venues) calls.push(...venue.protocol.movingFees.venueCalls(venue.deployment));
  for (const { poolId, entry, kindCalls } of page.reads) {
    calls.push({ address: poolId, abi: V3_FEE_READ_ABI, functionName: entry.venue.protocol.feeReadMethod ?? "fee" });
    calls.push(...kindCalls);
  }
  return calls;
}

function resultOf(answer: Answer): unknown {
  return answer.status === "success" ? answer.result : undefined;
}
