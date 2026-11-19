import type { Migration } from "../../migrate";
import { CENSUS_INIT } from "./001-init";

export const CENSUS_CREATION_POSITION: Migration = {
  id: 3,
  name: "census-creation-position",
  sql: `
    -- NULL marks a row collected before positions were stored; a re-dating scan fills it.
    ALTER TABLE census_pools ADD COLUMN block_number INTEGER CHECK (block_number >= 0);
    ALTER TABLE census_pools ADD COLUMN log_index INTEGER CHECK (log_index >= 0);
    CREATE INDEX census_pools_factory_block ON census_pools (factory, block_number);
  `,
};

/** The v4 census (migration 2) is parked, so the v2 census skips it. */
export const CENSUS_V2_MIGRATIONS: readonly Migration[] = [CENSUS_INIT, CENSUS_CREATION_POSITION];
