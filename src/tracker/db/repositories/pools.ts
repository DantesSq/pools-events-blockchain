import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { TrackerDb } from "../open";
import type { RegistryRecord } from "../../discovery/types";
import type { BlockInterval } from "../../logs/intervals";

/**
 * THE REGISTRY: every pool ever created, static metadata only.
 *
 * Inserts are IDEMPOTENT and first-writer-wins (`ON CONFLICT DO NOTHING`). A pool's registry row
 * keeps its original metadata and provenance across replays. A log scan flags discrepancies
 * for review instead of silently overwriting an earlier source's row.
 */

export interface PoolScope {
  chain: NormalizedChain;
  family: RegistryRecord["family"];
  /** factory or PoolManager, lowercase */
  sourceAddress: Address;
}

const flag = (value: boolean | null) => (value === null ? null : value ? 1 : 0);

/** Returns how many rows were actually NEW. */
export function upsertPools(db: TrackerDb, records: readonly RegistryRecord[]): number {
  if (records.length === 0) return 0;
  const insert = db.query(
    "INSERT INTO pools (chain, family, protocol, source_address, pool_id, token0, token1, fee, " +
      "tick_spacing, hooks, hook_flags, is_dynamic_fee, hook_class, created_block, source) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (chain, family, source_address, pool_id) DO NOTHING"
  );

  return db.transaction(() => {
    let inserted = 0;
    for (const r of records) {
      inserted += insert.run(
        r.chain,
        r.family,
        r.protocol,
        r.sourceAddress,
        r.poolId,
        r.token0,
        r.token1,
        r.fee,
        r.tickSpacing,
        r.hooks,
        r.hookFlags,
        flag(r.isDynamicFee),
        r.hookClass,
        r.createdBlock,
        r.source
      ).changes;
    }
    return inserted;
  })();
}

/**
 * Dates rows that were stored before their creation block was known. A stored date is never
 * rewritten: a disagreement is returned for review, like any other discovery discrepancy.
 */
export function fillCreatedBlocks(
  db: TrackerDb,
  scope: PoolScope,
  dated: Iterable<{ poolId: RegistryRecord["poolId"]; createdBlock: bigint }>
): { filled: number; disagreeing: RegistryRecord["poolId"][] } {
  const fill = db.query(
    "UPDATE pools SET created_block = ? WHERE chain = ? AND family = ? AND source_address = ? AND pool_id = ? AND created_block IS NULL"
  );
  const stored = db.query<{ created_block: number | null }, [string, string, string, string]>(
    "SELECT created_block FROM pools WHERE chain = ? AND family = ? AND source_address = ? AND pool_id = ?"
  );
  return db.transaction(() => {
    let filled = 0;
    const disagreeing: RegistryRecord["poolId"][] = [];
    for (const { poolId, createdBlock } of dated) {
      const changes = fill.run(createdBlock, scope.chain, scope.family, scope.sourceAddress, poolId).changes;
      filled += changes;
      if (changes > 0) continue;
      const row = stored.get(scope.chain, scope.family, scope.sourceAddress, poolId);
      if (row && row.created_block !== null && BigInt(row.created_block) !== createdBlock) disagreeing.push(poolId);
    }
    return { filled, disagreeing };
  })();
}

/**
 * Pools of one factory/manager, optionally only those created at or before `upToBlock` — the
 * number `factory.allPairsLength()` AT THAT BLOCK must equal.
 */
export function countPools(db: TrackerDb, scope: PoolScope, upToBlock?: bigint): number {
  const row =
    upToBlock === undefined
      ? db
          .query<{ n: number }, [string, string, string]>(
            "SELECT COUNT(*) AS n FROM pools WHERE chain = ? AND family = ? AND source_address = ?"
          )
          .get(scope.chain, scope.family, scope.sourceAddress)
      : db
          .query<{ n: number }, [string, string, string, bigint]>(
            "SELECT COUNT(*) AS n FROM pools WHERE chain = ? AND family = ? AND source_address = ? " +
              "AND created_block <= ?"
          )
          .get(scope.chain, scope.family, scope.sourceAddress, upToBlock);
  return row?.n ?? 0;
}

/** Ids of the pools created in `[fromBlock, toBlock]`, inclusive — for comparing with the chain. */
export function listPoolIds(db: TrackerDb, scope: PoolScope, fromBlock: bigint, toBlock: bigint): string[] {
  return db
    .query<{ pool_id: string }, [string, string, string, bigint, bigint]>(
      "SELECT pool_id FROM pools WHERE chain = ? AND family = ? AND source_address = ? " +
        "AND created_block >= ? AND created_block <= ? ORDER BY pool_id"
    )
    .all(scope.chain, scope.family, scope.sourceAddress, fromBlock, toBlock)
    .map((row) => row.pool_id);
}

/**
 * The largest pool id one source has stored for blocks `>= createdFrom` — the resume point of an
 * id-ordered discovery run. Ids are lowercase hex, so TEXT order here is the same order the
 * subgraph paginates in.
 */
export function maxPoolId(
  db: TrackerDb,
  scope: PoolScope,
  source: RegistryRecord["source"],
  createdFrom: bigint
): string | null {
  const row = db
    .query<{ id: string | null }, [string, string, string, string, bigint]>(
      "SELECT MAX(pool_id) AS id FROM pools WHERE chain = ? AND family = ? AND source_address = ? " +
        "AND source = ? AND created_block >= ?"
    )
    .get(scope.chain, scope.family, scope.sourceAddress, source, createdFrom);
  return row?.id ?? null;
}

export function flagDiscoveryDiscrepancies(
  db: TrackerDb,
  scope: PoolScope,
  range: BlockInterval,
  records: readonly RegistryRecord[]
): string[] {
  return db.transaction(() => {
    const observed = new Map(records.map((record) => [record.poolId, record.createdBlock]));
    const mismatches = new Set<string>();
    const within = db.query<{ pool_id: `0x${string}`; created_block: number }, [string, string, string, bigint, bigint]>(
      "SELECT pool_id, created_block FROM pools WHERE chain = ? AND family = ? AND source_address = ? " +
      "AND created_block >= ? AND created_block <= ?"
    ).all(scope.chain, scope.family, scope.sourceAddress, range.from, range.to);
    for (const row of within) {
      if (observed.get(row.pool_id) !== BigInt(row.created_block)) mismatches.add(row.pool_id);
    }
    // A misdated row may live outside this page; look up incoming IDs as well as stored dates.
    const existing = db.query<{ created_block: number | null }, [string, string, string, string]>(
      "SELECT created_block FROM pools WHERE chain = ? AND family = ? AND source_address = ? AND pool_id = ?"
    );
    for (const record of records) {
      const row = existing.get(scope.chain, scope.family, scope.sourceAddress, record.poolId);
      if (row && (row.created_block === null || BigInt(row.created_block) !== record.createdBlock)) mismatches.add(record.poolId);
    }
    const update = db.query(
      "UPDATE pools SET status = 'discovery-mismatch' WHERE chain = ? AND family = ? AND source_address = ? AND pool_id = ?"
    );
    for (const id of mismatches) update.run(scope.chain, scope.family, scope.sourceAddress, id);
    return [...mismatches];
  })();
}

export function countDiscoveryDiscrepancies(db: TrackerDb, scope: PoolScope): number {
  return db.query<{ n: number }, [string, string, string]>(
    "SELECT COUNT(*) AS n FROM pools WHERE chain = ? AND family = ? AND source_address = ? AND status = 'discovery-mismatch'"
  ).get(scope.chain, scope.family, scope.sourceAddress)?.n ?? 0;
}

export interface TokenPairPool {
  poolId: RegistryRecord["poolId"];
  sourceAddress: Address;
  protocol: string;
  token0: Address;
  token1: Address;
  /** null for v2 */
  tickSpacing: number | null;
  /** null for v2 */
  hooks: Address | null;
  /** v3: the pool's tier in hundredths of a bip; v4: the pool key's fee; null for v2 */
  fee: number | null;
}

/** What the registry would give for a record it does not hold yet. */
export function tokenPairPool(record: RegistryRecord): TokenPairPool {
  const { poolId, sourceAddress, protocol, token0, token1, tickSpacing, hooks, fee } = record;
  return { poolId, sourceAddress, protocol, token0, token1, tickSpacing, hooks, fee };
}

/**
 * Pools of one family by id. The sources are named too: they come before the id in the primary
 * key, so without them every lookup would walk the whole family.
 */
export function listPoolsByIds(
  db: TrackerDb,
  scope: Pick<PoolScope, "chain" | "family">,
  sources: readonly Address[],
  ids: readonly RegistryRecord["poolId"][]
): TokenPairPool[] {
  return db
    .query<TokenPairRow, [string, string, string, string]>(
      `SELECT ${TOKEN_PAIR_COLUMNS} FROM pools WHERE chain = ? AND family = ? ` +
        "AND source_address IN (SELECT value FROM json_each(?)) AND pool_id IN (SELECT value FROM json_each(?))"
    )
    .all(scope.chain, scope.family, JSON.stringify(sources.map((source) => source.toLowerCase())), JSON.stringify(ids))
    .map(toTokenPairPool);
}

/**
 * Pools of one family whose BOTH tokens are in `tokens` — the tracking rule's registry query.
 * The set travels as one JSON array so its size never meets SQLite's bound-variable limit.
 * SQLITE WALKS THE WHOLE FAMILY FOR IT (through `pools_source_block`, seen on 2026-12-20): 20 s for
 * BASE's 15.7M v4 pools on a laptop. Naming a token index was slower there, as a hub is on millions
 * of pools. `listPoolsBetween` is the query for a few tokens newly in the set.
 */
export function listPoolsByTokens(
  db: TrackerDb,
  scope: Pick<PoolScope, "chain" | "family">,
  tokens: Iterable<Address>
): TokenPairPool[] {
  const list = JSON.stringify([...new Set([...tokens].map((token) => token.toLowerCase()))]);
  return db
    .query<TokenPairRow, [string, string, string, string]>(
      `SELECT ${TOKEN_PAIR_COLUMNS} FROM pools WHERE chain = ? AND family = ? ` +
        "AND token0 IN (SELECT value FROM json_each(?)) AND token1 IN (SELECT value FROM json_each(?)) ORDER BY pool_id"
    )
    .all(scope.chain, scope.family, list, list)
    .map(toTokenPairPool);
}

/**
 * The same rule over the rows added after `version` (a `registryVersion`) only. `NOT INDEXED` leaves
 * SQLite the rowid to search by: left to itself it takes the primary key and walks the whole family
 * for a handful of new rows (2026-12-17).
 */
export function listPoolsByTokensSince(
  db: TrackerDb,
  scope: Pick<PoolScope, "chain" | "family">,
  tokens: Iterable<Address>,
  version: number
): TokenPairPool[] {
  const list = JSON.stringify([...new Set([...tokens].map((token) => token.toLowerCase()))]);
  return db
    .query<TokenPairRow, [number, string, string, string, string]>(
      `SELECT ${TOKEN_PAIR_COLUMNS} FROM pools NOT INDEXED WHERE rowid > ? AND chain = ? AND family = ? ` +
        "AND token0 IN (SELECT value FROM json_each(?)) AND token1 IN (SELECT value FROM json_each(?)) ORDER BY rowid"
    )
    .all(version, scope.chain, scope.family, list, list)
    .map(toTokenPairPool);
}

/**
 * Pools of one family with one token in `tokens` and the other in `listed`, which holds `tokens`
 * too: what `listPoolsByTokens(listed)` gains when `tokens` join the set. Each side through its
 * token index, named as in `listPoolsTouching`, so the cost is the pools of `tokens` and not the
 * family's. Every family's pools of a token are read, the index holding no family.
 */
export function listPoolsBetween(
  db: TrackerDb,
  scope: Pick<PoolScope, "chain" | "family">,
  tokens: Iterable<Address>,
  listed: Iterable<Address>
): TokenPairPool[] {
  const own = JSON.stringify([...new Set([...tokens].map((token) => token.toLowerCase()))]);
  const all = JSON.stringify([...new Set([...listed].map((token) => token.toLowerCase()))]);
  return db
    .query<TokenPairRow, [string, string, string, string, string, string, string, string, string]>(
      `SELECT ${TOKEN_PAIR_COLUMNS} FROM pools INDEXED BY pools_token0 ` +
        "WHERE chain = ? AND token0 IN (SELECT value FROM json_each(?)) AND family = ? AND token1 IN (SELECT value FROM json_each(?)) " +
        `UNION ALL SELECT ${TOKEN_PAIR_COLUMNS} FROM pools INDEXED BY pools_token1 ` +
        "WHERE chain = ? AND token1 IN (SELECT value FROM json_each(?)) AND family = ? AND token0 IN (SELECT value FROM json_each(?)) " +
        "AND token0 NOT IN (SELECT value FROM json_each(?)) ORDER BY pool_id"
    )
    .all(scope.chain, own, scope.family, all, scope.chain, own, scope.family, all, own)
    .map(toTokenPairPool);
}

/**
 * Pools of one family with EITHER token in `tokens`: who a token's pools reach, for the connectors.
 * Each side through its own token index, named: left to itself SQLite takes `pools_source_block`
 * and scans the whole family, about a second for ETH's 540,000 v2 pairs (2026-12-09). A pool with
 * both tokens in the set comes from the first side only.
 */
export function listPoolsTouching(
  db: TrackerDb,
  scope: Pick<PoolScope, "chain" | "family">,
  tokens: Iterable<Address>
): TokenPairPool[] {
  const list = JSON.stringify([...new Set([...tokens].map((token) => token.toLowerCase()))]);
  return db
    .query<TokenPairRow, [string, string, string, string, string, string, string]>(
      `SELECT ${TOKEN_PAIR_COLUMNS} FROM pools INDEXED BY pools_token0 ` +
        "WHERE chain = ? AND token0 IN (SELECT value FROM json_each(?)) AND family = ? " +
        `UNION ALL SELECT ${TOKEN_PAIR_COLUMNS} FROM pools INDEXED BY pools_token1 ` +
        "WHERE chain = ? AND token1 IN (SELECT value FROM json_each(?)) AND family = ? AND token0 NOT IN (SELECT value FROM json_each(?)) " +
        "ORDER BY pool_id"
    )
    .all(scope.chain, list, scope.family, scope.chain, list, scope.family, list)
    .map(toTokenPairPool);
}

/**
 * The tokens of `tokens` on more than `limit` of the chain's pools, every family counted. Each side
 * is counted in its token index alone and no further than the limit, so a token on eight million
 * pools (WETH on BASE) costs what one just over the limit does.
 */
export function tokensOnMorePoolsThan(db: TrackerDb, chain: NormalizedChain, tokens: Iterable<Address>, limit: number): Address[] {
  const list = JSON.stringify([...new Set([...tokens].map((token) => token.toLowerCase()))]);
  return db
    .query<{ token: Address }, [string, string, number, string, number, number]>(
      "SELECT list.value AS token FROM json_each(?) AS list WHERE " +
        "(SELECT COUNT(*) FROM (SELECT 1 FROM pools INDEXED BY pools_token0 WHERE chain = ? AND token0 = list.value LIMIT ?)) + " +
        "(SELECT COUNT(*) FROM (SELECT 1 FROM pools INDEXED BY pools_token1 WHERE chain = ? AND token1 = list.value LIMIT ?)) > ?"
    )
    .all(list, chain, limit + 1, chain, limit + 1, limit)
    .map(({ token }) => token);
}

/**
 * Moves whenever a pool is added, and only then: pools are only ever inserted (`upsertPools` skips
 * a stored one, nothing deletes), so a new row raises the highest rowid, while the updates touch
 * only `created_block` and `status`. SQLite finds the highest rowid without a scan.
 */
export function registryVersion(db: TrackerDb): number {
  return db.query<{ version: number | null }, []>("SELECT MAX(rowid) AS version FROM pools").get()?.version ?? 0;
}

type TokenPairRow = {
  pool_id: RegistryRecord["poolId"]; source_address: Address; protocol: string; token0: Address; token1: Address;
  tick_spacing: number | null; hooks: Address | null; fee: number | null;
};

const TOKEN_PAIR_COLUMNS = "pool_id, source_address, protocol, token0, token1, tick_spacing, hooks, fee";

function toTokenPairPool(row: TokenPairRow): TokenPairPool {
  return {
    poolId: row.pool_id, sourceAddress: row.source_address, protocol: row.protocol, token0: row.token0, token1: row.token1,
    tickSpacing: row.tick_spacing, hooks: row.hooks, fee: row.fee,
  };
}
