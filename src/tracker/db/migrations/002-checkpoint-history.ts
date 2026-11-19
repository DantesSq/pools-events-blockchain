import type { Migration } from "../migrate";

export const CHECKPOINT_HISTORY: Migration = {
  id: 2,
  name: "checkpoint-history",
  sql: `
    ALTER TABLE checkpoints RENAME TO checkpoints_legacy;
    CREATE TABLE checkpoints (
      chain           TEXT    NOT NULL,
      family          TEXT    NOT NULL,
      source_address  TEXT    NOT NULL,
      pool_id         TEXT    NOT NULL,
      block_number    INTEGER NOT NULL,
      block_hash      TEXT    NOT NULL,
      state           TEXT    NOT NULL,
      PRIMARY KEY (chain, family, source_address, block_number, pool_id)
    );
    INSERT INTO checkpoints (chain, family, source_address, pool_id, block_number, block_hash, state)
      SELECT chain, family, source_address, pool_id, block_number, block_hash, state FROM checkpoints_legacy;
    DROP TABLE checkpoints_legacy;

    -- Legacy per-pool rows have no evidence of a complete stream snapshot; do not synthesize headers.
    -- An empty tracked set still needs a header to preserve its processing position.
    CREATE TABLE checkpoint_batches (
      chain           TEXT    NOT NULL,
      family          TEXT    NOT NULL CHECK (family IN ('v2', 'v3', 'v4')),
      source_address  TEXT    NOT NULL,
      block_number    INTEGER NOT NULL CHECK (block_number >= 0),
      block_hash      TEXT    NOT NULL,
      pool_count      INTEGER NOT NULL CHECK (pool_count >= 0),
      PRIMARY KEY (chain, family, source_address, block_number)
    );
  `,
};
