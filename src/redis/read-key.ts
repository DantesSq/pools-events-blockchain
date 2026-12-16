import { RedisClient } from "bun";
import { withinTime } from "./within-time";

const CONNECT_TIMEOUT_MS = 5_000;
const READ_TIMEOUT_MS = 10_000;

/**
 * One key's value, null when there is none, over a connection opened for this read and closed after
 * it: an open one would keep the runner's process alive after it stopped. Rejects when the Redis
 * (`redisName` in the error) cannot be reached or does not answer in time.
 */
export async function readKey(url: string, key: string, redisName: string, timeoutMs = READ_TIMEOUT_MS): Promise<string | null> {
  const client = new RedisClient(url, {
    connectionTimeout: Math.min(CONNECT_TIMEOUT_MS, timeoutMs), autoReconnect: false, maxRetries: 0, enableOfflineQueue: false,
  });
  try {
    return await withinTime(connectAndGet(client, key), timeoutMs, redisName);
  } finally {
    client.close();
  }
}

async function connectAndGet(client: RedisClient, key: string): Promise<string | null> {
  await client.connect();
  return client.get(key);
}
