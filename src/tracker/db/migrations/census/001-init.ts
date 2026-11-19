import type { Migration } from "../../migrate";

// Each chain has its own census database; this is not part of the tracker migration list.
export const CENSUS_INIT: Migration = {
  id: 1,
  name: "census-init",
  sql: `
    CREATE TABLE census_pools (
      factory        TEXT NOT NULL,
      pair           TEXT NOT NULL,
      token0         TEXT NOT NULL,
      token1         TEXT NOT NULL,
      PRIMARY KEY (factory, pair)
    );

    -- Match the shared repositories so census progress uses the same interval and pin handling.
    CREATE TABLE coverage (
      stream_id   TEXT NOT NULL,
      from_block  INTEGER NOT NULL,
      to_block    INTEGER NOT NULL,
      PRIMARY KEY (stream_id, from_block),
      CHECK (from_block >= 0 AND to_block >= from_block)
    );

    CREATE TABLE cursors (
      stream_id     TEXT NOT NULL PRIMARY KEY,
      block_number  INTEGER NOT NULL,
      block_hash    TEXT NOT NULL,
      updated_at    INTEGER NOT NULL
    );
  `,
};
