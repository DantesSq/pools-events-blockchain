import type { Address } from "viem";
import type { BlockInterval } from "../../logs/intervals";
import type { TrackerDb } from "../open";
import { recordCoverage } from "./coverage";

// These are observed candidates; registering a factory enables deployment-specific verification.
export type CensusPool = {
  factory: Address;
  pair: Address;
  token0: Address;
  token1: Address;
  blockNumber: bigint;
  logIndex: number;
};

/** Rows collected before positions were stored stay undated until a re-dating scan reaches them. */
export type StoredCensusPool = Omit<CensusPool, "blockNumber" | "logIndex"> & {
  blockNumber: bigint | null;
  logIndex: number | null;
};

type Row = { factory: Address; pair: Address; token0: Address; token1: Address; block_number: number | null; log_index: number | null };

const COLUMNS = "factory, pair, token0, token1, block_number, log_index";

function fromRow(row: Row): StoredCensusPool {
  return {
    factory: row.factory, pair: row.pair, token0: row.token0, token1: row.token1,
    blockNumber: row.block_number === null ? null : BigInt(row.block_number),
    logIndex: row.log_index,
  };
}

export function commitCensusPage(db: TrackerDb, page: {
  streamId: string;
  range: BlockInterval;
  pools: readonly CensusPool[];
  onConflict?: (stored: StoredCensusPool, incoming: CensusPool) => "skip" | "reject";
}): number {
  const { streamId, range, pools } = page;
  if (!streamId.trim() || range.from < 0n || range.to < range.from) throw new Error("Invalid census page range or stream");

  const insert = db.query(
    `INSERT INTO census_pools (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (factory, pair) DO NOTHING`
  );
  const existing = db.query<Row, [string, string]>(
    `SELECT ${COLUMNS} FROM census_pools WHERE factory = ? AND pair = ?`
  );
  const setPosition = db.query(
    "UPDATE census_pools SET block_number = ?, log_index = ? WHERE factory = ? AND pair = ?"
  );

  return db.transaction(() => {
    let inserted = 0;
    for (const pool of pools) {
      if (pool.blockNumber < range.from || pool.blockNumber > range.to || !Number.isSafeInteger(pool.logIndex) || pool.logIndex < 0) {
        throw new Error(`Census pool ${pool.factory}:${pool.pair} lies outside its page`);
      }
      const factory = pool.factory.toLowerCase() as Address;
      const pair = pool.pair.toLowerCase() as Address;
      const token0 = pool.token0.toLowerCase() as Address;
      const token1 = pool.token1.toLowerCase() as Address;
      const changes = insert.run(factory, pair, token0, token1, pool.blockNumber, pool.logIndex).changes;

      if (changes === 0) {
        const stored = fromRow(existing.get(factory, pair)!);
        if (stored.token0 !== token0 || stored.token1 !== token1) {
          if (page.onConflict?.(stored, { ...pool, factory, pair, token0, token1 }) === "skip") continue;
          throw new Error(`Conflicting census pool ${factory}:${pair}`);
        }
        // The first creation log is the pool's position; scans may reach an earlier one later.
        const earlier = stored.blockNumber === null || stored.logIndex === null ||
          pool.blockNumber < stored.blockNumber ||
          (pool.blockNumber === stored.blockNumber && pool.logIndex < stored.logIndex);
        if (earlier) setPosition.run(pool.blockNumber, pool.logIndex, factory, pair);
      }
      inserted += changes;
    }
    // Scan coverage does not attest to the legitimacy of unknown factories.
    recordCoverage(db, streamId, range);
    return inserted;
  })();
}

/** `createdAfter` never returns undated rows — check `countUndatedCensusPools` before relying on it. */
export function listCensusPools(db: TrackerDb, factory: Address, createdAfter?: bigint): StoredCensusPool[] {
  if (createdAfter === undefined) {
    return db.query<Row, [string]>(
      `SELECT ${COLUMNS} FROM census_pools WHERE factory = ? ORDER BY pair`
    ).all(factory.toLowerCase()).map(fromRow);
  }
  return db.query<Row, [string, bigint]>(
    `SELECT ${COLUMNS} FROM census_pools WHERE factory = ? AND block_number > ? ORDER BY pair`
  ).all(factory.toLowerCase(), createdAfter).map(fromRow);
}

export function countCensusPools(db: TrackerDb, factory: Address): number {
  return db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM census_pools WHERE factory = ?")
    .get(factory.toLowerCase())!.n;
}

export function countUndatedCensusPools(db: TrackerDb, factory?: Address): number {
  return factory === undefined
    ? db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM census_pools WHERE block_number IS NULL").get()!.n
    : db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM census_pools WHERE factory = ? AND block_number IS NULL")
      .get(factory.toLowerCase())!.n;
}
