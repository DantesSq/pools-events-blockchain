import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Opens one chain's tracker database. ONE FILE PER CHAIN, and one process writing it, held to that
 * by `WriterLock` — which is the whole reason SQLite is enough here.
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

/**
 * For a writer handle. On Bun 1.3.14 `close()` alone leaves the WAL beside the file once a handle
 * has run 20 or more distinct `query` texts (measured 2026-12-21; Base's tracker kept 19 MB of it),
 * so the WAL is moved into the file first. It always closes: a WAL left behind is replayed by the
 * next open, so a checkpoint that fails or meets a reader is only told.
 */
export function closeTrackerDb(db: TrackerDb, log: Pick<Console, "warn"> = console): void {
  try {
    const { busy } = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
    if (busy) log.warn(`[db] ${db.filename}: a reader holds the WAL, so it stays beside the file until the next open`);
  } catch (error) {
    log.warn(`[db] ${db.filename}: WAL not moved into the file, the next open replays it: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    db.close();
  }
}
