import { Database, SQLiteError } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * One process at a time writes a chain's database. A runner that stops saves its cursor and deletes
 * every newer checkpoint, so of two runners on one file the one that stops later undoes the other.
 *
 * The lock is an exclusive transaction, never committed, on a file of its own beside the database.
 * The OS drops the file lock under it when the process ends, `kill -9` included, so none is left
 * behind; a paused process keeps it, since it may wake up and write. Readers do not take it.
 */
export class WriterLock {
  private readonly connection: Database;

  constructor(dbPath: string) {
    const path = `${dbPath}.lock`;
    mkdirSync(dirname(path), { recursive: true });
    const connection = new Database(path, { create: true });
    try {
      // refused at once: the other writer holds it for as long as it runs
      connection.exec("PRAGMA busy_timeout = 0");
      // the transaction writes nothing, so no journal file is needed beside the lock
      connection.exec("PRAGMA journal_mode = MEMORY");
      connection.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      connection.close();
      if (error instanceof SQLiteError && error.code === "SQLITE_BUSY") {
        throw new Error(`Another process is writing ${dbPath}; a paused one counts too: see \`jobs\` and \`pgrep -af bun\``);
      }
      throw error;
    }
    this.connection = connection;
  }

  release(): void {
    this.connection.close();
  }
}
