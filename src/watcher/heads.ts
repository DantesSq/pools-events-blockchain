import { RedisClient } from "bun";
import { headKey, parseHead, type StreamId, type WireHead } from "@/redis/contract";
import { withinTime } from "@/redis/within-time";

const CONNECT_TIMEOUT_MS = 2_000;
const COMMAND_TIMEOUT_MS = 3_000;

/**
 * Reads head records with `MGET` and nothing else, on a client of its own. Never a
 * `PublishConnection`: opening one starts a new epoch and clears the chain's records.
 */
export class HeadReader {
  private readonly url: string;
  private client: RedisClient | undefined;

  constructor(url: string) {
    this.url = url;
  }

  /** null where a stream has no record; throws when Redis does not answer */
  async read(chain: string, streams: readonly StreamId[]): Promise<Map<StreamId, WireHead | null>> {
    try {
      const client = await this.connected();
      const keys = streams.map((stream) => headKey(chain, stream));
      const values = await withinTime(client.send("MGET", keys), COMMAND_TIMEOUT_MS, "dex Redis") as (string | null)[];
      return new Map(streams.map((stream, index) => [stream, parseHead(values[index] ?? null)]));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    this.client?.close();
    this.client = undefined;
  }

  private async connected(): Promise<RedisClient> {
    if (this.client?.connected) return this.client;
    this.close();
    const client = new RedisClient(this.url, { connectionTimeout: CONNECT_TIMEOUT_MS, autoReconnect: false, maxRetries: 0, enableOfflineQueue: false });
    this.client = client;
    await withinTime(client.connect(), CONNECT_TIMEOUT_MS, "dex Redis");
    return client;
  }
}
