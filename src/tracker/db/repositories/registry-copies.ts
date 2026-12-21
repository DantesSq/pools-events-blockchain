import type { Address } from "viem";
import type { TrackerDb } from "../open";
import type { PoolScope, TokenPairPool } from "./pools";

/**
 * The copy of the pools a tracker follows, kept in its own file when the chain's registry is a file
 * of its own (D82), and what it covers: every pool of the family between `tokens` that the registry
 * held up to `version`.
 */
export interface RegistryCopy {
  tokens: ReadonlySet<Address>;
  /** the registry's MAX(rowid) when it was read */
  version: number;
  /** `registryRowKey` at `version` when it was read */
  versionPool: string;
}

type CopyScope = Pick<PoolScope, "chain" | "family">;

const POOL_COLUMNS = ["chain", "family", "protocol", "source_address", "pool_id", "token0", "token1", "fee", "tick_spacing", "hooks",
  "hook_flags", "is_dynamic_fee", "hook_class", "created_block", "source", "status"] as const;

type PoolRow = Record<(typeof POOL_COLUMNS)[number], string | number | null>;

export function readRegistryCopy(copy: TrackerDb, scope: CopyScope): RegistryCopy | undefined {
  const marks = copy
    .query<{ registry_version: number; version_pool: string }, [string, string]>(
      "SELECT registry_version, version_pool FROM registry_copies WHERE chain = ? AND family = ?"
    )
    .get(scope.chain, scope.family);
  if (!marks) return undefined;
  const tokens = copy
    .query<{ token: Address }, [string, string]>("SELECT token FROM registry_copy_tokens WHERE chain = ? AND family = ?")
    .all(scope.chain, scope.family)
    .map(({ token }) => token);
  return { tokens: new Set(tokens), version: marks.registry_version, versionPool: marks.version_pool };
}

/** The pool the registry holds at `rowid`, as `family:source_address:pool_id`; "" for none. */
export function registryRowKey(registry: TrackerDb, rowid: number): string {
  const row = registry
    .query<{ family: string; source_address: string; pool_id: string }, [number]>("SELECT family, source_address, pool_id FROM pools WHERE rowid = ?")
    .get(rowid);
  return row ? `${row.family}:${row.source_address}:${row.pool_id}` : "";
}

/**
 * Brings the copy up to `tokens` and `version`: the registry's rows of `pools` as they are stored,
 * then the token set and the marks, in one transaction of the copy, so a crash leaves the marks of
 * the rows before it. `previous` is the set the copy holds; undefined writes the whole set again.
 */
export function saveRegistryCopy(
  copy: TrackerDb,
  registry: TrackerDb,
  scope: CopyScope,
  change: { pools: readonly TokenPairPool[]; tokens: ReadonlySet<Address>; previous: ReadonlySet<Address> | undefined; version: number }
): void {
  const { pools, tokens, previous, version } = change;
  const rows = registryRows(registry, scope, pools);
  const versionPool = registryRowKey(registry, version);
  const insertPool = copy.query(
    `INSERT INTO pools (${POOL_COLUMNS.join(", ")}) VALUES (${POOL_COLUMNS.map(() => "?").join(", ")}) ` +
      "ON CONFLICT (chain, family, source_address, pool_id) DO NOTHING"
  );
  const addToken = copy.query("INSERT INTO registry_copy_tokens (chain, family, token) VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
  const dropToken = copy.query("DELETE FROM registry_copy_tokens WHERE chain = ? AND family = ? AND token = ?");
  const saveMarks = copy.query(
    "INSERT INTO registry_copies (chain, family, registry_version, version_pool) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (chain, family) DO UPDATE SET registry_version = excluded.registry_version, version_pool = excluded.version_pool"
  );
  copy.transaction(() => {
    for (const row of rows) insertPool.run(...POOL_COLUMNS.map((column) => row[column]));
    if (!previous) copy.query("DELETE FROM registry_copy_tokens WHERE chain = ? AND family = ?").run(scope.chain, scope.family);
    for (const token of tokens) if (!previous?.has(token)) addToken.run(scope.chain, scope.family, token);
    for (const token of previous ?? []) if (!tokens.has(token)) dropToken.run(scope.chain, scope.family, token);
    saveMarks.run(scope.chain, scope.family, version, versionPool);
  })();
}

/** Whole rows by primary key: the source comes first in it, so the ids are asked source by source. */
function registryRows(registry: TrackerDb, scope: CopyScope, pools: readonly TokenPairPool[]): PoolRow[] {
  const idsBySource = Map.groupBy(pools, ({ sourceAddress }) => sourceAddress.toLowerCase());
  const select = registry.query<PoolRow, [string, string, string, string]>(
    `SELECT ${POOL_COLUMNS.join(", ")} FROM pools WHERE chain = ? AND family = ? AND source_address = ? ` +
      "AND pool_id IN (SELECT value FROM json_each(?))"
  );
  return [...idsBySource].flatMap(([source, group]) =>
    select.all(scope.chain, scope.family, source, JSON.stringify(group.map(({ poolId }) => poolId))));
}
