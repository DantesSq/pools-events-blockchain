import type { Migration } from "../migrate";

export const REGISTRY_COPIES: Migration = {
  id: 6,
  name: "registry-copies",
  sql: `
    -- On a chain whose registry is a file of its own (D82), the tracker's file holds a copy of the
    -- pools it follows, and these say what the copy covers: every pool of the family between the
    -- tokens below that the registry held up to registry_version, its MAX(rowid) when it was read.
    CREATE TABLE registry_copies (
      chain             TEXT    NOT NULL,
      family            TEXT    NOT NULL CHECK (family IN ('v2', 'v3', 'v4')),
      registry_version  INTEGER NOT NULL,
      -- family:source_address:pool_id of the registry's row at registry_version: a VACUUM renumbers
      -- the rows, and then the version no longer says which rows were read
      version_pool      TEXT    NOT NULL,
      PRIMARY KEY (chain, family)
    );

    -- A row per token, so that a step writes what changed and not the whole set.
    CREATE TABLE registry_copy_tokens (
      chain   TEXT NOT NULL,
      family  TEXT NOT NULL,
      token   TEXT NOT NULL,
      PRIMARY KEY (chain, family, token)
    );
  `,
};
