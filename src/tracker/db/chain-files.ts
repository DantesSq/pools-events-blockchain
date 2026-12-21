import { existsSync } from "node:fs";
import type { ChainConfig } from "@/chains/types";
import { migrateWithConsent } from "./migrate";
import { closeTrackerDb, openTrackerDb, type TrackerDb } from "./open";
import { registryDbPath, trackerDbPath } from "./paths";
import { WriterLock } from "./writer-lock";

/**
 * The runner's files, each locked, opened and migrated: the tracker's, and on a chain with
 * `separateRegistry` the registry's beside it (D82). Without it `registry` is the tracker's handle.
 */
export class ChainFiles {
  readonly tracker: TrackerDb;
  readonly registry: TrackerDb;
  private readonly locks: WriterLock[] = [];
  private readonly handles: TrackerDb[] = [];

  constructor(config: Pick<ChainConfig, "chain" | "separateRegistry">, options: { migrate: boolean }) {
    const trackerPath = trackerDbPath(config.chain);
    const registryPath = registryDbPath(config);
    // a new empty registry would start a tracker that follows nothing and looks healthy
    if (registryPath !== trackerPath && !existsSync(registryPath)) {
      throw new Error(`${registryPath} is missing: ${config.chain} keeps its registry in a file of its own (D82)`);
    }
    try {
      this.tracker = this.open(trackerPath, options.migrate);
      this.registry = registryPath === trackerPath ? this.tracker : this.open(registryPath, options.migrate);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    for (const handle of this.handles.splice(0)) closeTrackerDb(handle);
    for (const lock of this.locks.splice(0)) lock.release();
  }

  private open(path: string, migrate: boolean): TrackerDb {
    this.locks.push(new WriterLock(path));
    const db = openTrackerDb(path);
    this.handles.push(db);
    migrateWithConsent(db, { allowed: migrate });
    return db;
  }
}
