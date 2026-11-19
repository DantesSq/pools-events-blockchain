import type { Migration } from "../../migrate";

export const CENSUS_V4: Migration = {
  id: 2,
  name: "census-v4-pools",
  sql: `
    CREATE TABLE census_v4_pools (
      manager TEXT NOT NULL,
      pool_id TEXT NOT NULL,
      token0 TEXT NOT NULL,
      token1 TEXT NOT NULL,
      fee INTEGER NOT NULL,
      tick_spacing INTEGER NOT NULL,
      hooks TEXT NOT NULL,
      hook_flags INTEGER NOT NULL,
      is_dynamic_fee INTEGER NOT NULL CHECK (is_dynamic_fee IN (0, 1)),
      hook_class INTEGER NOT NULL CHECK (hook_class BETWEEN 0 AND 3),
      PRIMARY KEY (manager, pool_id)
    );
  `,
};
