import type { TrackerDb } from "./open";
import { INIT } from "./migrations/001-init";
import { CHECKPOINT_HISTORY } from "./migrations/002-checkpoint-history";
import { STREAM_CHECKPOINTS } from "./migrations/003-stream-checkpoints";
import { POOLS_CREATED_BLOCK } from "./migrations/004-pools-created-block";
import { POOL_BANS } from "./migrations/005-pool-bans";
import { REGISTRY_COPIES } from "./migrations/006-registry-copies";
import { ALGEBRA_FAMILY } from "./migrations/007-algebra-family";

/**
 * Forward-only migrations. Each runs in its own transaction together with the row that records
 * it, so a crash mid-migration leaves the database at the previous version, never in between.
 *
 * There is no "down". A tracker database is rebuildable from the chain; the recovery path for a
 * bad migration is to fix it and rebuild, not to guess at an inverse.
 */

export interface Migration {
  /** strictly increasing, never reused, never edited after it has shipped */
  id: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [INIT, CHECKPOINT_HISTORY, STREAM_CHECKPOINTS, POOLS_CREATED_BLOCK, POOL_BANS, REGISTRY_COPIES, ALGEBRA_FAMILY];

function appliedIds(db: TrackerDb): Set<number> {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id          INTEGER NOT NULL PRIMARY KEY,
      name        TEXT    NOT NULL,
      applied_at  INTEGER NOT NULL
    )
  `);
  return new Set(db.query<{ id: number }, []>("SELECT id FROM schema_migrations").all().map((row) => row.id));
}

/**
 * For entry points that open real data files. A new database has nothing to lose and is
 * initialised freely; one that already holds data is migrated only when the operator asked.
 */
export function migrateWithConsent(
  db: TrackerDb,
  options: { allowed: boolean; migrations?: readonly Migration[] }
): number[] {
  const { allowed, migrations = MIGRATIONS } = options;
  const applied = appliedIds(db);
  const pending = migrations.filter((migration) => !applied.has(migration.id));
  if (applied.size > 0 && pending.length > 0 && !allowed) {
    const names = pending.map((migration) => `${migration.id} (${migration.name})`).join(", ");
    throw new Error(`Pending migrations: ${names}. Back up the database file, then re-run with --migrate`);
  }
  return migrate(db, migrations);
}

/** Applies whatever is pending, in order. Returns the ids applied by THIS call. */
export function migrate(db: TrackerDb, migrations: readonly Migration[] = MIGRATIONS): number[] {
  const applied = appliedIds(db);

  const ran: number[] = [];
  const ordered = [...migrations].sort((a, b) => a.id - b.id);
  for (const migration of ordered) {
    if (applied.has(migration.id)) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.query("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)").run(
        migration.id,
        migration.name,
        Date.now()
      );
    })();
    ran.push(migration.id);
  }
  return ran;
}
