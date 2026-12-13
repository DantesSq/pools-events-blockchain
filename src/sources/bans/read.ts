import { RedisClient } from "bun";
import { bansKey } from "@/redis/contract";
import { withinTime } from "@/redis/within-time";
import type { NormalizedChain } from "@/types/chains";

const CONNECT_TIMEOUT_MS = 5_000;
const READ_TIMEOUT_MS = 10_000;

/**
 * The ban list as its writer left it, null when there is none, over a connection opened for this
 * read and closed after it: the publisher's own may be inside a transaction when a timer asks, and
 * an open one would keep the runner's process alive after it stopped. Rejects when Redis cannot be
 * reached or does not answer in time.
 */
export async function readBanList(url: string, chain: NormalizedChain, timeoutMs = READ_TIMEOUT_MS): Promise<string | null> {
  const client = new RedisClient(url, {
    connectionTimeout: Math.min(CONNECT_TIMEOUT_MS, timeoutMs), autoReconnect: false, maxRetries: 0, enableOfflineQueue: false,
  });
  try {
    return await withinTime(connectAndGet(client, bansKey(chain)), timeoutMs, "dex Redis");
  } finally {
    client.close();
  }
}

async function connectAndGet(client: RedisClient, key: string): Promise<string | null> {
  await client.connect();
  return client.get(key);
}
