import type { Migration } from "../migrate";

export const STREAM_CHECKPOINTS: Migration = {
  id: 3,
  name: "stream-checkpoints",
  sql: `
    -- A checkpoint belongs to a STREAM (one log query), not a factory: v2's Sync is read once for
    -- the whole chain, so its stream is "v2"; a v4 stream is its PoolManager address.
    -- Rows from before migration 002 carried no batch header and were never restorable; they go.
    DROP TABLE checkpoints;
    DROP TABLE checkpoint_batches;

    CREATE TABLE checkpoint_batches (
      chain           TEXT    NOT NULL,
      family          TEXT    NOT NULL CHECK (family IN ('v2', 'v3', 'v4')),
      stream          TEXT    NOT NULL,
      block_number    INTEGER NOT NULL CHECK (block_number >= 0),
      block_hash      TEXT    NOT NULL,
      pool_count      INTEGER NOT NULL CHECK (pool_count >= 0),
      PRIMARY KEY (chain, family, stream, block_number)
    );

    CREATE TABLE checkpoints (
      chain           TEXT    NOT NULL,
      family          TEXT    NOT NULL,
      stream          TEXT    NOT NULL,
      block_number    INTEGER NOT NULL,
      pool_id         TEXT    NOT NULL,
      block_hash      TEXT    NOT NULL,
      status          TEXT    NOT NULL CHECK (status IN ('synced', 'resyncing')),
      state           TEXT    NOT NULL,
      PRIMARY KEY (chain, family, stream, block_number, pool_id)
    );
  `,
};
