import type { Migration } from "../migrate";

/**
 * Widens `family` CHECK constraints on `pools`, `checkpoint_batches`, and `registry_copies`
 * to allow the `'algebra'` CLMM family (Algebra 1.9 and Algebra Integral).
 */
export const ALGEBRA_FAMILY: Migration = {
  id: 7,
  name: "algebra-family",
  sql: `
    ALTER TABLE pools RENAME TO pools_v6;
    CREATE TABLE pools (
      chain           TEXT    NOT NULL,
      family          TEXT    NOT NULL CHECK (family IN ('v2', 'v3', 'v4', 'algebra')),
      protocol        TEXT    NOT NULL,
      source_address  TEXT    NOT NULL,
      pool_id         TEXT    NOT NULL,
      token0          TEXT    NOT NULL,
      token1          TEXT    NOT NULL,
      fee             INTEGER,
      tick_spacing    INTEGER,
      hooks           TEXT,
      hook_flags      INTEGER,
      is_dynamic_fee  INTEGER,
      hook_class      INTEGER,
      created_block   INTEGER,
      source          TEXT    NOT NULL,
      status          TEXT    NOT NULL DEFAULT 'registered',
      PRIMARY KEY (chain, family, source_address, pool_id)
    );
    INSERT INTO pools (
      chain, family, protocol, source_address, pool_id, token0, token1, fee,
      tick_spacing, hooks, hook_flags, is_dynamic_fee, hook_class, created_block, source, status
    )
      SELECT
        chain, family, protocol, source_address, pool_id, token0, token1, fee,
        tick_spacing, hooks, hook_flags, is_dynamic_fee, hook_class, created_block, source, status
      FROM pools_v6;
    DROP TABLE pools_v6;
    CREATE INDEX pools_token0 ON pools (chain, token0);
    CREATE INDEX pools_token1 ON pools (chain, token1);
    CREATE INDEX pools_source_block ON pools (chain, family, source_address, created_block);

    ALTER TABLE checkpoint_batches RENAME TO checkpoint_batches_v6;
    CREATE TABLE checkpoint_batches (
      chain           TEXT    NOT NULL,
      family          TEXT    NOT NULL CHECK (family IN ('v2', 'v3', 'v4', 'algebra')),
      stream          TEXT    NOT NULL,
      block_number    INTEGER NOT NULL CHECK (block_number >= 0),
      block_hash      TEXT    NOT NULL,
      pool_count      INTEGER NOT NULL CHECK (pool_count >= 0),
      PRIMARY KEY (chain, family, stream, block_number)
    );
    INSERT INTO checkpoint_batches (chain, family, stream, block_number, block_hash, pool_count)
      SELECT chain, family, stream, block_number, block_hash, pool_count FROM checkpoint_batches_v6;
    DROP TABLE checkpoint_batches_v6;

    ALTER TABLE registry_copies RENAME TO registry_copies_v6;
    CREATE TABLE registry_copies (
      chain             TEXT    NOT NULL,
      family            TEXT    NOT NULL CHECK (family IN ('v2', 'v3', 'v4', 'algebra')),
      registry_version  INTEGER NOT NULL,
      version_pool      TEXT    NOT NULL,
      PRIMARY KEY (chain, family)
    );
    INSERT INTO registry_copies (chain, family, registry_version, version_pool)
      SELECT chain, family, registry_version, version_pool FROM registry_copies_v6;
    DROP TABLE registry_copies_v6;
  `,
};
