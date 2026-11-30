import { RedisClient } from "bun";
import { CEX_CHAIN_KEY_PREFIX, type CexChainRow } from "./parse";

/** The two read commands used: cex owns the keyspace, nothing here may write to it. */
export type CexRedis = {
  scan(cursor: string, match: "MATCH", pattern: string, count: "COUNT", hint: number): Promise<[string, string[]]>;
  mget(...keys: string[]): Promise<(string | null)[]>;
};

/** cex's Redis listens on the VPS's loopback only, without a password. */
const DEFAULT_CEX_REDIS_URL = "redis://127.0.0.1:6379";

export function cexRedisUrl(): string {
  return process.env.CEX_REDIS_URL || DEFAULT_CEX_REDIS_URL;
}

const CONNECT_TIMEOUT_MS = 5_000;
const READ_TIMEOUT_MS = 30_000;
// Redis is single-threaded and shared with cex's publishers: small steps, never one long command
const SCAN_HINT = 1_000;
const MGET_SIZE = 500;

/**
 * Every chain row, over a connection opened for this read and closed after it: an open one would
 * keep the runner's process alive after it stopped. Rejects when Redis cannot be reached or does
 * not answer in time, and never waits for it to come back, since the runner's start awaits this.
 */
export async function readCexChainRows(url: string, timeoutMs = READ_TIMEOUT_MS): Promise<CexChainRow[]> {
  const client = new RedisClient(url, {
    connectionTimeout: Math.min(CONNECT_TIMEOUT_MS, timeoutMs), autoReconnect: false, maxRetries: 0, enableOfflineQueue: false,
  });
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => expired.reject(new Error(`cex Redis: no answer within ${timeoutMs} ms`)), timeoutMs);
  try {
    return await Promise.race([connectAndScan(client), expired.promise]);
  } finally {
    clearTimeout(timer);
    client.close();
  }
}

async function connectAndScan(client: RedisClient): Promise<CexChainRow[]> {
  await client.connect();
  return scanCexChainRows(client);
}

export async function scanCexChainRows(client: CexRedis): Promise<CexChainRow[]> {
  // a SCAN may return a key more than once
  const keys = new Set<string>();
  let cursor = "0";
  do {
    const [next, page] = await client.scan(cursor, "MATCH", `${CEX_CHAIN_KEY_PREFIX}*`, "COUNT", SCAN_HINT);
    for (const key of page) keys.add(key);
    cursor = next;
  } while (cursor !== "0");

  const rows: CexChainRow[] = [];
  const all = [...keys];
  for (let from = 0; from < all.length; from += MGET_SIZE) {
    const page = all.slice(from, from + MGET_SIZE);
    const values = await client.mget(...page);
    if (values.length !== page.length) throw new Error(`cex Redis: MGET answered ${values.length} of ${page.length} keys`);
    page.forEach((key, i) => rows.push({ key, value: values[i] ?? null }));
  }
  return rows;
}
