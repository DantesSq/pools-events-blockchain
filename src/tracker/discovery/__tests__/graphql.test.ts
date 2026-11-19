import { describe, expect, it } from "bun:test";
import { createGraphqlClient, GraphqlFatalError, subgraphUrl } from "../graphql";

type Reply = { status?: number; body?: unknown; throws?: string };

/** A scripted gateway: one reply per request, in order. Records every request and every sleep. */
function harness(replies: Reply[], options: { minIntervalMs?: number } = {}) {
  const requests: { url: string; body: { query: string; variables?: unknown } }[] = [];
  const sleeps: number[] = [];
  let clock = 0;

  const fakeFetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(init.body as string) });
    const reply = replies.shift();
    if (!reply) throw new Error("test ran out of scripted replies");
    if (reply.throws) throw new Error(reply.throws);
    const body = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {});
    return new Response(body, { status: reply.status ?? 200 });
  }) as unknown as typeof fetch;

  const client = createGraphqlClient({
    url: "https://gateway.example/api/SECRET-KEY/subgraphs/id/abc",
    label: "uniswap-v2 subgraph",
    fetch: fakeFetch,
    minIntervalMs: options.minIntervalMs ?? 0,
    maxRetries: 3,
    baseDelayMs: 100,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
  });
  return { client, requests, sleeps, advance: (ms: number) => (clock += ms) };
}

describe("subgraphUrl", () => {
  it("builds the gateway URL from an id and the key", () => {
    expect(subgraphUrl({ id: "abc", schemaFlavour: "uniswap-v2" }, "KEY")).toBe(
      "https://gateway.thegraph.com/api/KEY/subgraphs/id/abc"
    );
  });

  it("uses a full url as is, with no key needed", () => {
    expect(subgraphUrl({ url: "https://self.hosted/graphql", schemaFlavour: "uniswap-v2" }, "")).toBe(
      "https://self.hosted/graphql"
    );
  });

  it("refuses an id without a key instead of calling the gateway unauthenticated", () => {
    expect(() => subgraphUrl({ id: "abc", schemaFlavour: "uniswap-v2" }, "")).toThrow("GRAPH_API_KEY");
  });
});

describe("createGraphqlClient", () => {
  it("posts query and variables, and returns data", async () => {
    const h = harness([{ body: { data: { pairs: [{ id: "0x1" }] } } }]);
    const data = await h.client.query<{ pairs: { id: string }[] }>("query Q { pairs { id } }", { n: 1 });
    expect(data.pairs).toEqual([{ id: "0x1" }]);
    expect(h.requests[0]!.body).toEqual({ query: "query Q { pairs { id } }", variables: { n: 1 } });
  });

  it("retries 429, 5xx, network errors and gateway GraphQL errors, backing off exponentially", async () => {
    const h = harness([
      { status: 429 },
      { status: 502 },
      { throws: "socket hang up" },
      { body: { data: { ok: true } } },
    ]);
    expect(await h.client.query<{ ok: boolean }>("{ ok }")).toEqual({ ok: true });
    expect(h.sleeps).toEqual([100, 200, 400]);

    const indexer = harness([
      { body: { errors: [{ message: "bad indexers: BlockNotFound" }] } },
      { body: { data: { ok: true } } },
    ]);
    expect(await indexer.client.query<{ ok: boolean }>("{ ok }")).toEqual({ ok: true });
  });

  it("gives up after maxRetries, reporting the last reason", async () => {
    const h = harness([{ status: 503 }, { status: 503 }, { status: 503 }, { status: 503 }]);
    await expect(h.client.query("{ ok }")).rejects.toThrow("gave up after 4 attempts — uniswap-v2 subgraph: HTTP 503");
    expect(h.requests).toHaveLength(4);
  });

  it("does NOT retry a 4xx — a bad key or a bad query will not fix itself", async () => {
    const h = harness([{ status: 401 }]);
    await expect(h.client.query("{ ok }")).rejects.toBeInstanceOf(GraphqlFatalError);
    expect(h.requests).toHaveLength(1);
  });

  it("treats a 200 without data as a failure, not as an empty result", async () => {
    const h = harness([{ body: {} }, { body: { data: null } }, { body: "<html>" }, { body: { data: { ok: 1 } } }]);
    expect(await h.client.query<{ ok: number }>("{ ok }")).toEqual({ ok: 1 });
    expect(h.requests).toHaveLength(4);
  });

  it("never leaks the URL — it carries the API key", async () => {
    const h = harness([{ status: 401 }]);
    const error = await h.client.query("{ ok }").catch((e: Error) => e);
    expect((error as Error).message).not.toContain("SECRET-KEY");
    expect((error as Error).message).toContain("uniswap-v2 subgraph");
  });

  it("spaces requests by minIntervalMs, and does not wait when enough time has passed", async () => {
    const h = harness(
      [{ body: { data: 1 } }, { body: { data: 2 } }, { body: { data: 3 } }],
      { minIntervalMs: 250 }
    );
    await h.client.query("{ a }");
    await h.client.query("{ b }");
    expect(h.sleeps).toEqual([250]);

    h.advance(1_000);
    await h.client.query("{ c }");
    expect(h.sleeps).toEqual([250]);
  });
});
