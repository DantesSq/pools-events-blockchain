import { toEventSelector } from "viem";
import type { NormalizedChain } from "@/types/chains";
import { RpcError } from "../providers/errors";
import type { LogRangeRequest } from "./get-logs";
import { logFromHyperSync } from "./hypersync-log";
import type { LogPage, LogSource } from "./types";

const METHOD = "hypersync_query";
const LOG_FIELDS = ["removed", "log_index", "transaction_index", "transaction_hash", "block_hash", "block_number",
  "address", "data", "topic0", "topic1", "topic2", "topic3"];
const MAX_ATTEMPTS = 4;
const BASE_RETRY_MS = 2_000;

type HyperSyncAnswer = { data?: unknown; next_block?: unknown; archive_height?: unknown };

/**
 * History logs from Envio's HyperSync instead of `eth_getLogs`: an answer covers as many blocks as
 * hold about a thousand matching logs, where an RPC page covers a fixed range. It is an indexer's
 * copy of the chain, so whoever reads through it still checks the pages against the chain itself.
 *
 * The token is a secret: it travels in a header and is cut out of any error text.
 */
export class HyperSyncLogSource implements LogSource {
  readonly chain: NormalizedChain;
  private readonly url: string;
  private readonly token: string;
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<unknown>;
  private readonly now: () => number;
  // From the service's own rate-limit headers: no request leaves before this time.
  private readyAt = 0;

  constructor(options: {
    chain: NormalizedChain;
    url: string;
    token: string;
    fetch?: typeof fetch;
    timeoutMs?: number;
    sleep?: (ms: number) => Promise<unknown>;
    now?: () => number;
  }) {
    if (!options.token) throw new Error("HyperSync needs an API token");
    this.chain = options.chain;
    this.url = options.url.replace(/\/+$/, "");
    this.token = options.token;
    this.fetch = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.sleep = options.sleep ?? Bun.sleep;
    this.now = options.now ?? Date.now;
  }

  async page(request: LogRangeRequest): Promise<LogPage> {
    const { fromBlock, toBlock, address, event } = request;
    if (fromBlock < 0n || toBlock < fromBlock || toBlock >= BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RpcError("Invalid block interval", { method: METHOD, knownKind: "invalid-request" });
    }
    if (!event || address === undefined || request.events !== undefined || request.args !== undefined) {
      throw new RpcError("HyperSync pages read one event of named addresses", { method: METHOD, knownKind: "invalid-request" });
    }
    const answer = await this.query({
      from_block: Number(fromBlock),
      // exclusive on their side
      to_block: Number(toBlock) + 1,
      logs: [{ address: [address].flat(), topics: [[toEventSelector(event)]] }],
      field_selection: { log: LOG_FIELDS },
    });

    const next = answer.next_block;
    if (typeof next !== "number" || !Number.isSafeInteger(next) || BigInt(next) > toBlock + 1n) {
      throw new RpcError("HyperSync answer has no usable next block", { method: METHOD, knownKind: "invalid-response" });
    }
    const to = BigInt(next) - 1n;
    const height = typeof answer.archive_height === "number" ? BigInt(answer.archive_height) : undefined;
    if (height !== undefined && (height < fromBlock || height < to)) {
      throw new RpcError(`HyperSync is at block ${height}, below the page asked for`, { method: METHOD, knownKind: "behind-head" });
    }
    if (to < fromBlock || !Array.isArray(answer.data)) {
      throw new RpcError("HyperSync answer covers no block or has no data", { method: METHOD, knownKind: "invalid-response" });
    }
    try {
      const logs = answer.data.flatMap((part: { logs?: unknown[] } | null) => part?.logs ?? []).map(logFromHyperSync);
      if (logs.some((log) => log.blockNumber < fromBlock || log.blockNumber > to)) throw new Error("HyperSync log outside its page");
      return { from: fromBlock, to, logs };
    } catch (error) {
      throw new RpcError(error instanceof Error ? error.message : String(error), { method: METHOD, knownKind: "invalid-response", cause: error });
    }
  }

  private async query(body: object): Promise<HyperSyncAnswer> {
    for (let attempt = 1; ; attempt++) {
      const wait = this.readyAt - this.now();
      if (wait > 0) await this.sleep(wait);
      const outcome = await this.attempt(body);
      if (!(outcome instanceof RpcError)) return outcome;
      const retriable = outcome.kind === "rate-limited" || outcome.kind === "transient" || outcome.kind === "timeout";
      if (!retriable || attempt >= MAX_ATTEMPTS) throw outcome;
      this.readyAt = Math.max(this.readyAt, this.now() + BASE_RETRY_MS * 2 ** (attempt - 1));
    }
  }

  /** One request: the answer, or the failure for `query` to weigh. A stop raised by the caller's `fetch` is thrown as it is. */
  private async attempt(body: object): Promise<HyperSyncAnswer | RpcError> {
    let response: Response;
    try {
      response = await this.fetch(`${this.url}/query`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (error instanceof RpcError) throw error;
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return new RpcError(timedOut ? "HyperSync request timed out" : "HyperSync request failed",
        { method: METHOD, knownKind: timedOut ? "timeout" : "transient" });
    }
    this.pace(response.headers, response.status === 429);
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      const kind = response.status === 429 ? "rate-limited" : response.status >= 500 ? "transient" : "invalid-request";
      return new RpcError(`HyperSync answered HTTP ${response.status}: ${text.split(this.token).join("***").slice(0, 200)}`,
        { method: METHOD, httpStatus: response.status, knownKind: kind });
    }
    try {
      return JSON.parse(text) as HyperSyncAnswer;
    } catch {
      return new RpcError("HyperSync answer is not JSON", { method: METHOD, knownKind: "invalid-response" });
    }
  }

  /** Holds the next request back until the window resets, once the headers say this one used the last of it. */
  private pace(headers: Headers, refused: boolean): void {
    const remaining = Number(headers.get("x-ratelimit-remaining"));
    const cost = Number(headers.get("x-ratelimit-cost"));
    const seconds = Number(headers.get("retry-after") ?? headers.get("x-ratelimit-reset"));
    const spent = headers.has("x-ratelimit-remaining") && headers.has("x-ratelimit-cost") && remaining < cost;
    if ((refused || spent) && Number.isFinite(seconds) && seconds >= 0) {
      this.readyAt = Math.max(this.readyAt, this.now() + (seconds + 1) * 1000);
    }
  }
}
