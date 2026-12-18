import { describe, expect, it } from "bun:test";
import { toEventSelector } from "viem";
import { LogDiscoverySource } from "../../discovery/log-source";
import { hash, poolCreatedLog, v3 } from "../../discovery/__tests__/creation-fixtures";
import { RpcError } from "../../providers/errors";
import type { RpcPool } from "../../providers/pool";
import type { LogRangeRequest } from "../get-logs";
import { logFromHyperSync } from "../hypersync-log";
import { HyperSyncLogSource } from "../hypersync-source";
import type { LogPage } from "../types";

const TOKEN = "offline-hypersync-token";
const FROM = v3.deployBlock;
const created = [poolCreatedLog({ blockNumber: FROM }), poolCreatedLog({ blockNumber: FROM + 5n, fee: 500 })];
const request: LogRangeRequest = { streamId: "creation", shape: "address", address: v3.target.sourceAddress,
  event: v3.creationEvent.event, strict: false, fromBlock: FROM, toBlock: FROM + 9n };

function row(log: LogPage["logs"][number], changes: Record<string, unknown> = {}) {
  return { removed: null, log_index: log.logIndex, transaction_index: log.transactionIndex, transaction_hash: log.transactionHash,
    block_hash: log.blockHash, block_number: Number(log.blockNumber), address: log.address, data: log.data,
    topic0: log.topics[0], topic1: log.topics[1] ?? null, topic2: log.topics[2] ?? null, topic3: log.topics[3] ?? null, ...changes };
}

function answer(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: init.status ?? 200, headers: init.headers });
}

function harness(answers: (Response | Error)[]) {
  const sent: { url: string; headers: Record<string, string>; body: any }[] = [];
  const sleeps: number[] = [];
  const clock = { now: 1_000_000 };
  const source = new HyperSyncLogSource({
    chain: "ETH", url: "https://hypersync.test/", token: TOKEN,
    now: () => clock.now,
    sleep: async (ms) => { sleeps.push(ms); clock.now += ms; },
    fetch: (async (input: string, init: RequestInit) => {
      sent.push({ url: input, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      const next = answers.shift();
      if (!next) throw new Error("Unscripted HyperSync request");
      if (next instanceof Error) throw next;
      return next;
    }) as unknown as typeof fetch,
  });
  return { source, sent, sleeps, clock };
}

const whole = (rows: unknown[], next = Number(FROM) + 10) => ({ data: [{ logs: rows }], next_block: next, archive_height: next + 100 });

describe("HyperSync log source", () => {
  it("asks for one event of one address up to an exclusive end, with the token in a header", async () => {
    const t = harness([answer(whole(created.map((log) => row(log))))]);
    const page = await t.source.page(request);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.url).toBe("https://hypersync.test/query");
    expect(t.sent[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(t.sent[0]!.body.from_block).toBe(Number(FROM));
    expect(t.sent[0]!.body.to_block).toBe(Number(FROM) + 10);
    expect(t.sent[0]!.body.logs).toEqual([{ address: [v3.target.sourceAddress], topics: [[toEventSelector(v3.creationEvent.event)]] }]);
    expect(t.sent[0]!.body.field_selection.log).toContain("block_hash");
    expect(page.from).toBe(FROM);
    expect(page.to).toBe(FROM + 9n);
    expect(page.logs).toEqual(created.map((log) => ({ address: log.address, blockHash: log.blockHash, blockNumber: log.blockNumber,
      data: log.data, logIndex: log.logIndex, transactionHash: log.transactionHash, transactionIndex: log.transactionIndex,
      removed: false, topics: log.topics })));
  });

  it("ends the page where the answer stopped, and joins the answer's parts", async () => {
    const t = harness([answer({ data: [{ logs: [row(created[0]!)] }, {}, { logs: [] }], next_block: Number(FROM) + 3, archive_height: Number(FROM) + 500 })]);
    const page = await t.source.page(request);
    expect(page.to).toBe(FROM + 2n);
    expect(page.logs).toHaveLength(1);
  });

  it("refuses an answer that went nowhere, went past the request or outran its own height", async () => {
    for (const body of [
      { data: [], next_block: Number(FROM), archive_height: Number(FROM) + 500 },
      { data: [], next_block: Number(FROM) + 11, archive_height: Number(FROM) + 500 },
      { data: [], next_block: Number(FROM) + 10, archive_height: Number(FROM) + 3 },
      { data: [] },
      { next_block: Number(FROM) + 10 },
    ]) {
      await expect(harness([answer(body)]).source.page(request)).rejects.toBeInstanceOf(RpcError);
    }
    await expect(harness([answer({ data: [], next_block: Number(FROM), archive_height: Number(FROM) - 1 })]).source.page(request))
      .rejects.toMatchObject({ kind: "behind-head" });
  });

  it("refuses a log outside the page and a row that is not a whole log", async () => {
    const outside = harness([answer(whole([row(created[1]!)], Number(FROM) + 3))]);
    await expect(outside.source.page(request)).rejects.toMatchObject({ kind: "invalid-response" });
    for (const changes of [{ block_hash: null }, { transaction_index: null }, { block_number: "1" }, { topic0: null },
      { topic1: null }, { data: "zz" }, { address: "0x12" }, { log_index: -1 }]) {
      const t = harness([answer(whole([row(created[0]!, changes)]))]);
      await expect(t.source.page(request)).rejects.toMatchObject({ kind: "invalid-response" });
    }
    expect(() => logFromHyperSync(null)).toThrow("not an object");
    expect(logFromHyperSync(row(created[0]!, { removed: true })).removed).toBe(true);
  });

  it("refuses filters it does not translate, before any request", async () => {
    const t = harness([]);
    const { address: _address, ...topicOnly } = request;
    for (const bad of [{ ...topicOnly, shape: "sparse-topic" }, { ...request, event: undefined, events: [v3.creationEvent.event] },
      { ...request, args: {} }, { ...request, toBlock: FROM - 1n }] as LogRangeRequest[]) {
      await expect(t.source.page(bad)).rejects.toMatchObject({ kind: "invalid-request" });
    }
    expect(t.sent).toHaveLength(0);
  });

  it("waits for the window to reset once the headers say it is spent", async () => {
    const spent = { "x-ratelimit-remaining": "0", "x-ratelimit-cost": "1000", "x-ratelimit-reset": "7" };
    const open = { "x-ratelimit-remaining": "14000", "x-ratelimit-cost": "1000", "x-ratelimit-reset": "58" };
    const t = harness([answer(whole([]), { headers: open }), answer(whole([]), { headers: spent }), answer(whole([]))]);
    await t.source.page(request);
    await t.source.page(request);
    expect(t.sleeps).toEqual([]);
    await t.source.page(request);
    expect(t.sleeps).toEqual([8_000]);
  });

  it("tries again after a refusal for pace, a server error or a lost connection", async () => {
    const t = harness([answer("slow down", { status: 429, headers: { "retry-after": "10" } }), answer("down", { status: 503 }),
      new Error("socket closed"), answer(whole([]))]);
    expect((await t.source.page(request)).to).toBe(FROM + 9n);
    expect(t.sent).toHaveLength(4);
    expect(t.sleeps).toEqual([11_000, 4_000, 8_000]);
  });

  it("gives up after four attempts", async () => {
    const t = harness([1, 2, 3, 4].map(() => answer("down", { status: 500 })));
    await expect(t.source.page(request)).rejects.toMatchObject({ kind: "transient", httpStatus: 500 });
    expect(t.sent).toHaveLength(4);
  });

  it("does not retry a refused token, and keeps the token out of the error", async () => {
    const t = harness([answer(`{"error":"Your token ${TOKEN} is malformed."}`, { status: 401 })]);
    const error = await t.source.page(request).catch((caught) => caught);
    expect(error).toMatchObject({ kind: "invalid-request", httpStatus: 401 });
    expect(error.message).toContain("is malformed");
    expect(error.message).not.toContain(TOKEN);
    expect(t.sent).toHaveLength(1);
  });

  it("passes on a stop raised inside the caller's fetch without another attempt", async () => {
    const stop = new RpcError("Discovery stopped: request-budget", { method: "hypersync_query", knownKind: "execution" });
    const t = harness([stop, answer(whole([]))]);
    await expect(t.source.page(request)).rejects.toBe(stop);
    expect(t.sent).toHaveLength(1);
  });

  it("refuses to start without a token", () => {
    expect(() => new HyperSyncLogSource({ chain: "ETH", url: "https://hypersync.test", token: "" })).toThrow("API token");
  });

  it("feeds log discovery: its pages become checked registry records", async () => {
    const pin = { number: FROM + 9n, hash: hash("pin") };
    const pool = { async use(_selector, work) {
      return work({ getBlock: async () => ({ number: pin.number, hash: pin.hash }) } as never, {} as never);
    }, stats: () => [] } satisfies RpcPool;
    const forged = row(created[1]!, { address: "0x00000000000000000000000000000000000000aa" });
    const t = harness([answer(whole([row(created[0]!)], Number(FROM) + 4)), answer(whole([forged]))]);
    const warnings: string[] = [];
    const source = new LogDiscoverySource({ pool, logs: t.source, deployment: v3, confirmations: 32, log: { warn: (message) => warnings.push(message) } });

    const first = await source.page({ from: FROM, to: pin.number, pin });
    expect(first.range).toEqual({ from: FROM, to: FROM + 3n });
    expect(first.rejected).toBe(0);
    expect(first.records.map((record) => record.createdBlock)).toEqual([FROM]);
    expect(first.records[0]!.source).toBe("logs");

    const second = await source.page({ from: FROM + 4n, to: pin.number, pin });
    expect(second.range).toEqual({ from: FROM + 4n, to: pin.number });
    expect(second.records).toEqual([]);
    expect(second.rejected).toBe(1);
    expect(warnings).toHaveLength(1);
  });
});
