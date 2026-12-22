import type { Address } from "viem";
import { algebraVenueBySourceId } from "@/pools/algebra/protocols/registry";
import { getV2Protocol, isV2ProtocolId } from "@/pools/v2/protocols/registry";
import { v3VenueBySourceId } from "@/pools/v3/protocols/registry";
import { underFeeCap } from "@/tracker/clmm/fee-cap";
import type { AlgebraStream, AlgebraTrackedState } from "@/tracker/algebra/state";
import type { TrackerDb } from "@/tracker/db/open";
import { listPoolsByIds, tokenPairPool, type TokenPairPool } from "@/tracker/db/repositories/pools";
import { discoveryDeployments } from "@/tracker/discovery/targets";
import type { TipPools } from "@/tracker/discovery/tip-pools";
import type { BlockHeader } from "@/tracker/logs/types";
import type { StreamMetrics } from "@/tracker/metrics/collector";
import type { StateStream } from "@/tracker/state/stream";
import type { StreamScope } from "@/tracker/state/types";
import type { PoolId } from "@/tracker/state/undo-journal";
import type { TokenCatalog } from "@/tracker/tokens";
import type { FactoryFee, FactoryFees } from "@/tracker/v2/fees/factory-fees";
import type { V2Stream, V2TrackedState } from "@/tracker/v2/state";
import type { V3PoolFee, V3PoolFees } from "@/tracker/v3/fees/pool-fees";
import type { V3Stream, V3TrackedState } from "@/tracker/v3/state";
import type { V4Stream, V4TrackedState } from "@/tracker/v4/state";
import type { EffectiveWhitelist } from "@/tracker/whitelist/manager";
import type { NormalizedChain } from "@/types/chains";
import { PublishConnection, SupersededError } from "./connection";
import { CONTRACT_VERSION, type StreamId, type WireHead, type WireListedToken, type WirePool, type WireToken } from "./contract";
import { PublishedPools, type LeftOut } from "./published-pools";
import { algebraRecord, camelotRecord, listedTokens, solidlyRecord, solidlyV1Record, ticksPriceable, v2Priceable, v2Record, v3Record, v4Record, type PoolFacts } from "./records";

/** between a failure and the next try: a Redis that hangs must not cost every step its timeout */
const RETRY_MS = 10_000;

export type PublishResult =
  | { kind: "published"; records: number; removed: number }
  | { kind: "failed"; error: unknown }
  /** waiting for the next try, or given up to another publisher */
  | { kind: "paused" };

export type RedisPublisherOptions = {
  url: string;
  chain: NormalizedChain;
  db: TrackerDb;
  /** new pools discovery has not committed yet (D53) */
  tip?: Pick<TipPools, "pools">;
  tokens: Pick<TokenCatalog, "get">;
  /** the metrics of one state stream's output */
  metrics?: (stream: StreamId) => StreamMetrics;
  commandTimeoutMs?: number;
  retryMs?: number;
  now?: () => number;
  log?: Pick<Console, "info" | "warn" | "error">;
};

type StreamOutput = { pools: PublishedPools; registry: Map<PoolId, TokenPairPool>; block: BlockHeader | undefined };
/** `json` is what is compared: the whitelist says nothing of a stablecoin flag that changed */
type HeldTable = { tokens: WireListedToken[]; json: string };
type WrittenTable = { epoch: number; rev: number; json: string; count: number };
type Priceable<State> = (state: State) => boolean;
/** nothing when the record cannot be made: the pool's fee or spacing is not known */
type Encode<State, Terms> = (facts: PoolFacts, state: State, pool: TokenPairPool, terms: Terms | undefined) => WirePool | undefined;
/**
 * What a pool's record takes from outside its stream: the same object for as long as it holds, so
 * one that arrives, changes or goes rewrites the record with no state change (`PublishedPools`).
 */
type TermsOf<Terms> = (poolId: PoolId) => Terms | undefined;

/**
 * Keeps Redis equal to the state streams (D46), one call per stream that has just read up to the
 * head. Everything that can fail is contained here: the tracker runs on without Redis, and the next
 * call that reaches it starts a new epoch and writes everything again.
 */
export class RedisPublisher {
  private readonly options: RedisPublisherOptions;
  private readonly now: () => number;
  private readonly log: Pick<Console, "info" | "warn" | "error">;
  private connection: PublishConnection | undefined;
  private streams = new Map<StreamId, StreamOutput>();
  private heldTable: HeldTable | undefined;
  private writtenTable: WrittenTable | undefined;
  private retryAt = 0;
  private superseded = false;
  private failures = 0;
  /** Serializes all socket transactions (`WATCH/MULTI/EXEC`) across concurrent family publishers. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: RedisPublisherOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? console;
  }

  /** `fees`: the v2 workflow's, for the pools whose factory sets their fee. Without them those pools wait. */
  publishV2(stream: V2Stream, head: BlockHeader, fees?: Pick<FactoryFees, "get">, options?: { skipIfUnchanged?: boolean }): Promise<PublishResult> {
    return this.publish(stream, head, v2Priceable, encodeV2, fees && ((poolId) => fees.get(poolId)), options);
  }

  /** `fees`: the v3 workflow's, for mutable-fee v3 forks. Immutable forks ignore it; mutable forks wait until read. */
  publishV3(stream: V3Stream, head: BlockHeader, fees?: Pick<V3PoolFees, "get">, options?: { skipIfUnchanged?: boolean }): Promise<PublishResult> {
    return this.publish(stream, head, ticksPriceable, encodeV3, fees && ((poolId) => fees.get(poolId)), options);
  }

  publishV4(stream: V4Stream, head: BlockHeader, options?: { skipIfUnchanged?: boolean }): Promise<PublishResult> {
    return this.publish(stream, head, ticksPriceable, encodeV4, undefined, options);
  }

  publishAlgebra(stream: AlgebraStream, head: BlockHeader, options?: { skipIfUnchanged?: boolean }): Promise<PublishResult> {
    return this.publish(stream, head, ticksPriceable, encodeAlgebra, undefined, options);
  }

  /**
   * The whitelist the token table should show. Nothing is written here: the table goes out with the
   * next stream publish, so it never comes between the commands of a transaction on the one connection.
   */
  holdTokenTable(whitelist: Pick<EffectiveWhitelist, "tokens">): void {
    const tokens = listedTokens(whitelist);
    const json = JSON.stringify(tokens);
    if (json !== this.heldTable?.json) this.heldTable = { tokens, json };
  }

  status() {
    const table = this.writtenTable;
    return {
      epoch: this.connection?.epoch, failures: this.failures, superseded: this.superseded,
      streams: [...this.streams].map(([stream, { pools, block }]) => ({ stream, pools: pools.size, block: block?.number, leftOut: pools.leftOutCounts() })),
      tokens: table && { rev: table.rev, count: table.count },
    };
  }

  /** Never throws: a stop must not depend on Redis. Waits for any in-flight publish before retiring. */
  async close(): Promise<void> {
    return this.serialize(async () => {
      const connection = this.connection;
      this.connection = undefined;
      if (!connection) return;
      try { await connection.retire(); }
      catch (error) { this.log.warn(`[redis] heads not withdrawn, they expire by themselves: ${messageOf(error)}`); }
      finally { connection.close(); }
    });
  }

  /** `head` is the block the stream's cursor stands at. Serialized so concurrent families never interleave `MULTI/EXEC`. */
  private publish<State extends object, Event, Terms extends object = never>(
    stream: StateStream<State, Event>,
    head: BlockHeader,
    priceable: Priceable<State>,
    encode: Encode<State, Terms>,
    termsOf?: TermsOf<Terms>,
    options?: { skipIfUnchanged?: boolean },
  ): Promise<PublishResult> {
    return this.serialize(async () => {
      if (this.superseded || this.now() < this.retryAt) return { kind: "paused" };
      const id = streamIdOf(stream.scope);
      const metrics = this.options.metrics?.(id);
      const began = performance.now();
      try {
        const connection = await this.connected();
        await this.writeTokenTable(connection);
        const { records, removed, moved, skipped } = await this.write(connection, id, stream, head, priceable, encode, termsOf, options?.skipIfUnchanged === true);
        if (!skipped) {
          metrics?.time("publish", performance.now() - began);
          metrics?.page(records + removed);
          if (moved && head.timestamp !== undefined) metrics?.time("block-age", this.now() - Number(head.timestamp) * 1000);
        }
        return { kind: "published", records, removed };
      } catch (error) {
        metrics?.error(error);
        this.disconnect(error);
        return { kind: "failed", error };
      }
    });
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async write<State extends object, Event, Terms extends object>(
    connection: PublishConnection,
    id: StreamId,
    stream: StateStream<State, Event>,
    head: BlockHeader,
    priceable: Priceable<State>,
    encode: Encode<State, Terms>,
    termsOf: TermsOf<Terms> | undefined,
    skipIfUnchanged = false,
  ) {
    const output = this.outputOf(id);
    const { pools } = output;
    const states = stream.states();
    const statuses = stream.statuses();
    const { changed, gone } = pools.compare(states, statuses, termsOf);
    const candidates = changed.filter((poolId) => statuses.get(poolId) === "synced" && priceable(states.get(poolId)! as State));
    this.loadRegistry(output, stream.scope, candidates);

    const records: WirePool[] = [];
    const removed: PoolId[] = [];
    const usable = new Set(candidates);
    for (const poolId of changed) {
      const state = states.get(poolId)! as State;
      const terms = termsOf?.(poolId);
      const made = usable.has(poolId) ? this.recordOf(id, poolId, state, output, encode, terms)
        : statuses.get(poolId) === "synced" ? "unpriceable" : "resyncing";
      if (typeof made !== "string") records.push(made);
      else if (pools.has(poolId)) removed.push(poolId);
      pools.look(poolId, { state, status: statuses.get(poolId), terms }, typeof made === "string" ? made : "published");
    }
    for (const poolId of gone) {
      if (pools.has(poolId)) removed.push(poolId);
      pools.forget(poolId);
      output.registry.delete(poolId);
    }

    const wireHead: WireHead = {
      v: CONTRACT_VERSION, epoch: connection.epoch, stream: id, block: Number(head.number), hash: head.hash,
      blockTime: head.timestamp === undefined ? null : Number(head.timestamp), publishedAt: this.now(), pools: pools.size,
    };
    const moved = output.block?.hash !== head.hash;
    if (moved || records.length > 0 || removed.length > 0) await connection.writeStep({ stream: id, records, removed, head: wireHead });
    else if (skipIfUnchanged) return { records: 0, removed: 0, moved: false, skipped: true };
    else await connection.refreshHead(wireHead);
    output.block = head;
    return { records: records.length, removed: removed.length, moved, skipped: false };
  }

  /** Before the stream's own write, so no head of an epoch stands before its table. */
  private async writeTokenTable(connection: PublishConnection): Promise<void> {
    const held = this.heldTable;
    const written = this.writtenTable;
    if (!held) return;
    const sameEpoch = written !== undefined && written.epoch === connection.epoch;
    if (sameEpoch && written.json === held.json) return;
    const rev = sameEpoch ? written.rev + 1 : 1;
    await connection.writeTokenTable(rev, held.tokens);
    this.writtenTable = { epoch: connection.epoch, rev, json: held.json, count: held.tokens.length };
  }

  private recordOf<State, Terms>(id: StreamId, poolId: PoolId, state: State, output: StreamOutput, encode: Encode<State, Terms>, terms: Terms | undefined): WirePool | Extract<LeftOut, "noFacts" | "noDecimals" | "incomplete"> {
    const pool = output.registry.get(poolId);
    // a new pool restored from a checkpoint before the tip is read again: no state change may announce it later
    if (!pool) return "noFacts";
    const token0 = this.tokenOf(pool.token0);
    const token1 = this.tokenOf(pool.token1);
    if (!token0 || !token1) return "noDecimals";
    const facts = { chain: this.options.chain, stream: id, id: poolId, protocol: pool.protocol, source: pool.sourceAddress, token0, token1 };
    return encode(facts, state, pool, terms) ?? "incomplete";
  }

  private tokenOf(address: Address): WireToken | undefined {
    const metadata = this.options.tokens.get(address);
    return metadata && { address, decimals: metadata.decimals, symbol: metadata.symbol };
  }

  /**
   * A pool's registry row never changes, so each is read once, and only for a pool that has something
   * to publish. A pool the registry does not hold yet takes the same facts from the tip.
   */
  private loadRegistry(output: StreamOutput, scope: StreamScope, poolIds: readonly PoolId[]): void {
    const missing = poolIds.filter((poolId) => !output.registry.has(poolId));
    if (missing.length === 0) return;
    const { db, chain, tip } = this.options;
    const sources = scope.family === "v4"
      ? [scope.stream as Address]
      : discoveryDeployments(chain).filter(({ target }) => target.family === scope.family).map(({ target }) => target.sourceAddress);
    for (const pool of listPoolsByIds(db, { chain, family: scope.family }, sources, missing)) output.registry.set(pool.poolId, pool);
    const unknown = new Set(missing.filter((poolId) => !output.registry.has(poolId)));
    if (unknown.size === 0 || !tip) return;
    const sourceSet = new Set(sources.map((source) => source.toLowerCase()));
    for (const record of tip.pools(scope.family)) {
      if (unknown.has(record.poolId) && sourceSet.has(record.sourceAddress)) output.registry.set(record.poolId, tokenPairPool(record));
    }
  }

  private outputOf(id: StreamId): StreamOutput {
    let output = this.streams.get(id);
    if (!output) {
      output = { pools: new PublishedPools(), registry: new Map(), block: undefined };
      this.streams.set(id, output);
    }
    return output;
  }

  private async connected(): Promise<PublishConnection> {
    if (this.connection) return this.connection;
    const { url, chain, commandTimeoutMs } = this.options;
    const connection = new PublishConnection(url, chain, commandTimeoutMs);
    try {
      await connection.start(this.now());
    } catch (error) {
      connection.close();
      throw error;
    }
    // the epoch cleared Redis: what was published before counts for nothing
    this.streams = new Map();
    this.connection = connection;
    this.log.info(`[redis] publishing ${chain}, epoch ${connection.epoch}`);
    return connection;
  }

  private disconnect(error: unknown): void {
    this.connection?.close();
    this.connection = undefined;
    this.failures++;
    if (error instanceof SupersededError) {
      this.superseded = true;
      this.log.error(`[redis] publishing stopped: ${error.message}`);
      return;
    }
    const retryMs = this.options.retryMs ?? RETRY_MS;
    this.retryAt = this.now() + retryMs;
    this.log.warn(`[redis] not published, trying again in ${retryMs / 1000} s: ${messageOf(error)}`);
  }
}

/** v4's stream is named by its PoolManager; v2's and v3's is the family itself. The watcher names the streams it expects with it. */
export function streamIdOf(scope: StreamScope): StreamId {
  return scope.family === "v4" ? `v4:${scope.stream}` : scope.family;
}

function encodeV2(facts: PoolFacts, state: V2TrackedState, pool: TokenPairPool, fee: FactoryFee | undefined): WirePool | undefined {
  if (!isV2ProtocolId(pool.protocol)) return undefined;
  const source = getV2Protocol(pool.protocol).fee;
  if (source.kind === "static") return v2Record(facts, state, source.bps);
  // polled fees, read by the v2 workflow: no record until read.
  if (!fee) return undefined;
  if (source.kind === "factory-getFee" && "feeBps" in fee) return solidlyRecord(facts, state, fee);
  if (source.kind === "factory-pairFee" && "feeBps" in fee) return solidlyV1Record(facts, state, fee);
  if (source.kind === "pair-camelot" && "fee0" in fee) return camelotRecord(facts, state, fee);
  return undefined;
}

function encodeV3(facts: PoolFacts, state: V3TrackedState, pool: TokenPairPool, polledFee: V3PoolFee | undefined): WirePool | undefined {
  if (!state.band || pool.tickSpacing === null) return undefined;
  const venue = v3VenueBySourceId(facts.chain as NormalizedChain, pool.sourceAddress);
  if (!venue || venue.protocol.feeMutability === "unclassified") return undefined;
  if (venue.protocol.feeMutability === "immutable") {
    return v3Record(facts, state, state.band, pool.tickSpacing);
  }
  if (!polledFee || !underFeeCap(polledFee.fee)) return undefined;
  return v3Record(facts, { ...state, fee: polledFee.fee }, state.band, pool.tickSpacing);
}

function encodeV4(facts: PoolFacts, state: V4TrackedState, pool: TokenPairPool): WirePool | undefined {
  return state.band && pool.tickSpacing !== null && pool.hooks !== null ? v4Record(facts, state, state.band, pool.tickSpacing, pool.hooks) : undefined;
}

function encodeAlgebra(facts: PoolFacts, state: AlgebraTrackedState, pool: TokenPairPool): WirePool | undefined {
  if (!state.band || state.tickSpacing <= 0) return undefined;
  if (!underFeeCap(state.feeZto) || !underFeeCap(state.feeOtz)) return undefined;
  const venue = algebraVenueBySourceId(facts.chain as NormalizedChain, pool.sourceAddress);
  if (!venue) return undefined;
  return algebraRecord(facts, state, state.band, venue.protocol.tickStepMode);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
