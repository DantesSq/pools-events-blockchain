import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Opens one chain's tracker database. ONE FILE PER CHAIN, one tracker process per chain, therefore
 * exactly one writer per file — which is the whole reason SQLite is enough here.
 *
 * Everything that knows this is SQLite lives under `tracker/db/`. Callers get a handle and pass it
 * to repository functions; they never write SQL, so a later move to Postgres touches this folder
 * only.
 */

export type TrackerDb = Database;

export interface OpenOptions {
  /**
   * Other processes (the searcher, a quote API) may open the file, but never write to it. A
   * read-only handle cannot change `journal_mode` — the writer already set WAL, and WAL is a
   * property of the FILE, so readers inherit it.
   */
  readonly?: boolean;
  /** ms a statement waits on a lock before SQLITE_BUSY. Readers hit this during a checkpoint. */
  busyTimeoutMs?: number;
}

export function openTrackerDb(path: string, options: OpenOptions = {}): TrackerDb {
  const { readonly = false, busyTimeoutMs = 5000 } = options;

  if (!readonly && path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = readonly ? new Database(path, { readonly: true }) : new Database(path, { create: true });

  db.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
  db.exec("PRAGMA foreign_keys = ON");
  if (!readonly) {
    // WAL: readers never block the writer. NORMAL: fsync at checkpoint, not per commit — a power
    // loss can drop the last commits but cannot corrupt the file, and every commit here is
    // replayable from logs by construction (cursor and data share one transaction).
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
  }
  return db;
}
