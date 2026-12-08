import type { Migration } from "../migrate";

export const POOLS_CREATED_BLOCK: Migration = {
  id: 4,
  name: "pools-created-block",
  sql: `
    -- Head discovery checks one factory's pools by creation block on every cycle (its discrepancy
    -- check and the v2 pair count); without this they read every pool of the factory (D52).
    CREATE INDEX pools_source_block ON pools (chain, family, source_address, created_block);
  `,
};
