import type { Migration } from "../migrate";

export const POOL_BANS: Migration = {
  id: 5,
  name: "pool-bans",
  sql: `
    -- The pools of the ban list (D65), kept so that a banned pool stays out after a restart while
    -- the list's key is missing. A lifted ban's row is deleted: its writer keeps the history.
    CREATE TABLE pool_bans (
      chain      TEXT    NOT NULL,
      -- v2, v3 or v4:<PoolManager>, as the Redis contract names a state stream
      stream     TEXT    NOT NULL,
      pool_id    TEXT    NOT NULL,
      -- the token of the pool that refuses it
      token      TEXT    NOT NULL,
      reason     TEXT    NOT NULL,
      -- the block the writer checked it at
      block      INTEGER NOT NULL,
      note       TEXT,
      first_seen INTEGER NOT NULL,
      PRIMARY KEY (chain, stream, pool_id)
    );
  `,
};
