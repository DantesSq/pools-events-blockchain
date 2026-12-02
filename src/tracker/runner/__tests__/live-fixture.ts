import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ETHEREUM } from "@/chains/ethereum";
import { createEndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool, type RpcPool } from "../../providers/pool";

export const root = resolve(import.meta.dir, "../../../..");

export type Budget = { sent: number; byMethod: Record<string, number> };

/** A pool over the real ETH endpoints that sends at most `maxRequests`, and counts them by method. */
export function budgetedPool(maxRequests: number): { pool: RpcPool; budget: Budget } {
  const budget: Budget = { sent: 0, byMethod: {} };
  const pool = createRpcPool({
    config: ETHEREUM,
    createClient: (url, instrument, measured) => createEndpointClient(url, {
      supportsBatch: measured.supportsBatch === true,
      instrument: (method, send) => instrument(method, () => {
        if (budget.sent >= maxRequests) throw new RpcError("Live test budget exhausted", { method, knownKind: "execution" });
        budget.sent++;
        budget.byMethod[method] = (budget.byMethod[method] ?? 0) + 1;
        return send();
      }),
    }),
  });
  return { pool, budget };
}

export async function canonicalHash(pool: RpcPool, number: bigint) {
  const block = await pool.use({ role: "head" }, (client) => client.getBlock({ blockNumber: number }));
  return block.hash?.toLowerCase();
}

/** A disposable copy of the ETH registry in a new working directory; the real file is only read. */
export function copyDatabases(prefix: string): string {
  const cwd = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(cwd, "data"));
  // serialize includes committed WAL data; copying the .db file alone can lose recent pages.
  for (const name of ["ETH.db"]) {
    const source = new Database(join(root, "data", name), { readonly: true });
    try { writeFileSync(join(cwd, "data", name), source.serialize()); }
    finally { source.close(); }
  }
  return cwd;
}

/** A fresh start on the copy: without its checkpoints, every family's stream begins from a snapshot. */
export function dropCheckpoints(cwd: string) {
  const db = new Database(join(cwd, "data", "ETH.db"));
  try {
    db.run("DELETE FROM checkpoints");
    db.run("DELETE FROM checkpoint_batches");
  } finally { db.close(); }
}

/** One runner process in `cwd`, killed if it outlives its own time budget; returns its newest report. */
export async function runTracker(cwd: string, args: string[], killAfterMs: number) {
  return await startTracker(cwd, args, killAfterMs).finished;
}

/** As `runTracker`, with the process at hand while it runs, to signal it; `env` is added to this process's own. */
export function startTracker(cwd: string, args: string[], killAfterMs: number, env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, "--no-env-file", join(root, "src/main.ts"), ...args], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  return { child, finished: trackerFinished(cwd, child, killAfterMs) };
}

async function trackerFinished(cwd: string, child: Bun.Subprocess<"ignore", "pipe", "pipe">, killAfterMs: number) {
  const timer = setTimeout(() => child.kill("SIGKILL"), killAfterMs);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const reportName = readdirSync(join(cwd, "data")).filter((name) => name.startsWith("tracker.") && name.endsWith(".json")).sort().at(-1);
    const report = reportName ? JSON.parse(readFileSync(join(cwd, "data", reportName), "utf8")) : undefined;
    return { code, stdout, stderr, report };
  } finally { clearTimeout(timer); }
}

export function integrity(path: string) {
  const db = new Database(path, { readonly: true });
  try { return db.query("PRAGMA integrity_check").all(); }
  finally { db.close(); }
}
