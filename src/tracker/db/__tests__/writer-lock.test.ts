import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WriterLock } from "../writer-lock";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
const holder = join(import.meta.dir, "hold-writer-lock.ts");

function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "writer-lock-"));
  directories.push(directory);
  return join(directory, "data/ETH.db");
}

async function holdInAnotherProcess(dbPath: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", holder, dbPath], { stdout: "pipe", stderr: "inherit" });
  const { value } = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(value)).toBe("held\n");
  return child;
}

describe("writer lock", () => {
  it("refuses a second writer until the first releases, and leaves only its own file beside the database", () => {
    const path = databasePath();
    const first = new WriterLock(path);
    expect(readdirSync(dirname(path))).toEqual(["ETH.db.lock"]);
    expect(() => new WriterLock(path)).toThrow(`Another process is writing ${path}; a paused one counts too`);
    first.release();
    new WriterLock(path).release();
  });

  it("refuses while another process holds it, also while that process is paused, and is free once it is killed", async () => {
    const path = databasePath();
    const child = await holdInAnotherProcess(path);
    try {
      expect(() => new WriterLock(path)).toThrow("Another process is writing");
      child.kill("SIGSTOP");
      // a signal is delivered asynchronously
      await Bun.sleep(100);
      expect(() => new WriterLock(path)).toThrow("Another process is writing");
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    new WriterLock(path).release();
  });
});
