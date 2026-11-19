import type { Migration } from "../migrate";

/**
 * The initial schema.
 *
 * ENCODING, decided once and kept:
 *  - addresses, v4 PoolIds and block hashes: lowercase 0x-hex TEXT
 *  - anything wider than a signed 64-bit integer (reserves, sqrtPriceX96, liquidity, liquidityNet):
 *    DECIMAL TEXT — never REAL, never INTEGER
 *  - block numbers, log indexes, fee, tick, tickSpacing, hook flags: INTEGER
 *  - timestamps: unix milliseconds, INTEGER
 *  - booleans: INTEGER 0/1, NULL meaning "not determined yet"
 *
 * Plain portable SQL on purpose (no WITHOUT ROWID, no INSERT OR REPLACE, no JSON functions), so
 * the Postgres move is a type rename.
 */
export const INIT: Migration = {
  id: 1,
  name: "init",
  sql: `
    -- THE REGISTRY: every pool ever created, static metadata only. Never filtered by token — adding
    -- a token later must be a query against this table, not new subgraph or RPC traffic.
    CREATE TABLE pools (
      chain           TEXT    NOT NULL,
      family          TEXT    NOT NULL CHECK (family IN ('v2', 'v3', 'v4')),
      protocol        TEXT    NOT NULL,
      -- factory (v2/v3) or PoolManager (v4). Part of the key because a v4 PoolId is only unique
      -- UNDER its manager: the same PoolKey hashes to the same id in every singleton.
      source_address  TEXT    NOT NULL,
      -- opaque: pair/pool address, or v4 PoolId
      pool_id         TEXT    NOT NULL,
      token0          TEXT    NOT NULL,
      token1          TEXT    NOT NULL,
      -- NULL for v2, where the fee comes from the protocol descriptor and not from the pool
      fee             INTEGER,
      tick_spacing    INTEGER,
      hooks           TEXT,
      -- v4 only. hook_flags = uint160(hooks) & 0x3FFF; is_dynamic_fee = (fee == 0x800000).
      -- hook_class is DERIVED from those two and stored only so tiering can filter on it.
      hook_flags      INTEGER,
      is_dynamic_fee  INTEGER,
      hook_class      INTEGER,
      -- NULL when the source cannot know it (v2 allPairs enumeration)
      created_block   INTEGER,
      -- which DiscoverySource first reported it: 'subgraph' | 'logs' | 'allPairs'
      source          TEXT    NOT NULL,
      status          TEXT    NOT NULL DEFAULT 'registered',
      PRIMARY KEY (chain, family, source_address, pool_id)
    );
    CREATE INDEX pools_token0 ON pools (chain, token0);
    CREATE INDEX pools_token1 ON pools (chain, token1);

    -- Filled LAZILY, when a pool is promoted to tracked — never for the whole registry.
    CREATE TABLE tokens (
      chain               TEXT    NOT NULL,
      address             TEXT    NOT NULL,
      decimals            INTEGER,
      symbol              TEXT,
      -- trust flags, found by simulation. NULL = unverified, which consumers treat as unsafe.
      is_fee_on_transfer  INTEGER,
      is_rebasing         INTEGER,
      is_restricted       INTEGER,
      trust_checked_block INTEGER,
      PRIMARY KEY (chain, address)
    );

    -- DISCOVERY streams: merged, inclusive block intervals already scanned. Gaps = the complement.
    CREATE TABLE coverage (
      stream_id   TEXT    NOT NULL,
      from_block  INTEGER NOT NULL,
      to_block    INTEGER NOT NULL,
      PRIMARY KEY (stream_id, from_block),
      CHECK (from_block >= 0 AND to_block >= from_block)
    );

    -- STATE streams: one contiguous cursor each. Advanced in the SAME transaction as the writes
    -- of the block or poll window it covers.
    CREATE TABLE cursors (
      stream_id     TEXT    NOT NULL PRIMARY KEY,
      block_number  INTEGER NOT NULL,
      block_hash    TEXT    NOT NULL,
      updated_at    INTEGER NOT NULL
    );

    -- Block-stamped dumps of tracked state, so a restart replays from here instead of resnapshotting.
    -- state is JSON with every bigint serialised as a decimal string.
    CREATE TABLE checkpoints (
      chain           TEXT    NOT NULL,
      family          TEXT    NOT NULL,
      source_address  TEXT    NOT NULL,
      pool_id         TEXT    NOT NULL,
      block_number    INTEGER NOT NULL,
      block_hash      TEXT    NOT NULL,
      state           TEXT    NOT NULL,
      PRIMARY KEY (chain, family, source_address, pool_id)
    );

    -- One row per token PER SOURCE, so provenance survives. The effective whitelist is computed
    -- from these rows; 'deny' is a role so that precedence is one ordered list.
    CREATE TABLE whitelist_entries (
      chain       TEXT    NOT NULL,
      address     TEXT    NOT NULL,
      source      TEXT    NOT NULL,
      role        TEXT    NOT NULL CHECK (role IN ('deny', 'hub', 'target', 'connector')),
      first_seen  INTEGER NOT NULL,
      -- last SUCCESSFUL refresh that still listed it
      last_seen   INTEGER NOT NULL,
      -- first successful refresh that did NOT list it; NULL while listed. The grace period counts
      -- from here and not from last_seen, so a source that is merely DOWN never ages its entries.
      absent_since INTEGER,
      active      INTEGER NOT NULL,
      meta        TEXT,
      PRIMARY KEY (chain, address, source)
    );
    CREATE INDEX whitelist_entries_source ON whitelist_entries (chain, source);
  `,
};
