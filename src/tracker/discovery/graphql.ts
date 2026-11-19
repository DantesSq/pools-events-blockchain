import type { SubgraphRef } from "@/types/subgraph";

/**
 * A deliberately small GraphQL client for subgraph reads: POST, retry with backoff, a minimum
 * interval between requests, nothing else. No caching, no schema types, no dependency.
 *
 * THE API KEY LIVES IN THE URL (The Graph gateway's scheme), so the URL is a secret. It is never
 * put in an error message or a log line — errors carry `label` instead.
 */

export interface GraphqlClient {
  query<T>(query: string, variables?: Record<string, unknown>): Promise<T>;
}

export interface GraphqlClientOptions {
  url: string;
  /** what errors and logs call this endpoint, in place of the secret URL */
  label: string;
  fetch?: typeof fetch;
  /** floor between two requests — the gateway rate-limits per key */
  minIntervalMs?: number;
  /** attempts AFTER the first; delays double from `baseDelayMs` */
  maxRetries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
}

/** A failure that another attempt cannot fix: a 4xx, or a response that is not GraphQL at all. */
export class GraphqlFatalError extends Error {}

const GATEWAY = "https://gateway.thegraph.com/api";

/** `id` → gateway URL with the key from the environment; `url` → used as is. */
export function subgraphUrl(ref: SubgraphRef, apiKey = process.env.GRAPH_API_KEY): string {
  if (ref.url !== undefined) return ref.url;
  if (!apiKey) throw new Error("GRAPH_API_KEY is not set — required for gateway subgraph ids");
  return `${GATEWAY}/${apiKey}/subgraphs/id/${ref.id}`;
}

export function createGraphqlClient(options: GraphqlClientOptions): GraphqlClient {
  const {
    url,
    label,
    fetch: doFetch = fetch,
    minIntervalMs = 100,
    maxRetries = 5,
    baseDelayMs = 500,
    timeoutMs = 30_000,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
  } = options;

  let lastRequestAt = -Infinity;

  async function attempt<T>(body: string): Promise<T> {
    const wait = lastRequestAt + minIntervalMs - now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = now();

    const response = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status === 429 || response.status >= 500) {
      throw new Error(`${label}: HTTP ${response.status}`);
    }
    if (!response.ok) throw new GraphqlFatalError(`${label}: HTTP ${response.status}`);

    let parsed: { data?: T; errors?: { message?: string }[] };
    try {
      parsed = (await response.json()) as typeof parsed;
    } catch {
      throw new Error(`${label}: response is not JSON`);
    }
    // The gateway reports indexer trouble ("bad indexers", "block not found on this indexer") as
    // GraphQL errors with HTTP 200 — transient, and routed differently on the next attempt.
    if (parsed.errors?.length) {
      throw new Error(`${label}: ${parsed.errors.map((e) => e.message ?? "?").join("; ")}`);
    }
    if (parsed.data === undefined || parsed.data === null) {
      throw new Error(`${label}: response has no data`);
    }
    return parsed.data;
  }

  return {
    async query<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
      const body = JSON.stringify({ query, variables });
      let lastError: unknown;
      for (let tries = 0; tries <= maxRetries; tries++) {
        if (tries > 0) await sleep(baseDelayMs * 2 ** (tries - 1));
        try {
          return await attempt<T>(body);
        } catch (error) {
          if (error instanceof GraphqlFatalError) throw error;
          lastError = error;
        }
      }
      // a transport error may quote the URL it failed to reach — and the URL carries the key
      const reason = (lastError instanceof Error ? lastError.message : String(lastError)).replaceAll(
        url,
        "<url>"
      );
      throw new Error(`${label}: gave up after ${maxRetries + 1} attempts — ${reason}`);
    },
  };
}
