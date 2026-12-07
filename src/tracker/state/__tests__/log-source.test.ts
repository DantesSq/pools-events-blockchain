import { describe, expect, it } from "bun:test";
import { keccak256, stringToHex, zeroAddress } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { JournalLogSource } from "../../logs/journal-source";
import { RangeLogSource } from "../../logs/source";
import type { LogRangeRequest, PrepareLogPage } from "../../logs/get-logs";
import type { BlockHeader, LogPage, LogSource } from "../../logs/types";
import type { EndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { PageValidationError } from "../prepare-page";

const hash = (label: string) => keccak256(stringToHex(label));
const request: LogRangeRequest = {
  streamId: "state:test", shape: "dense-topic", event: UNIV2_SYNC_EVENT, fromBlock: 100n, toBlock: 103n,
};
const header = (number: bigint, branch = "a"): BlockHeader => ({
  number, hash: hash(`${branch}:${number}`), parentHash: hash(`${branch}:${number - 1n}`),
});
const entry = (blockNumber = 100n, logIndex = 0, branch = "a"): LogPage["logs"][number] => ({
  address: zeroAddress, blockNumber, blockHash: header(blockNumber, branch).hash,
  transactionHash: hash(`tx:${branch}:${blockNumber}`), transactionIndex: 0, logIndex,
  removed: false, topics: [], data: "0x",
});

type Answer = { logs?: LogPage["logs"] | Error; head?: bigint | Error; waitForHead?: Promise<void> };
type Script = { url: string; range?: number; answers: Answer[] };

function harness(scripts: Script[], preparePage?: PrepareLogPage) {
  const calls: { url: string; from: bigint; to: bigint }[] = [];
  const warnings: string[] = [];
  let headers: readonly BlockHeader[] = [header(100n), header(101n), header(102n), header(103n)];
  const config = {
    ...ETHEREUM,
    getLogs: { initialRange: 4, minUsefulRange: 1, maxRange: 8, tipByBlockHash: false },
    rpcs: scripts.map((script) => ({
      url: script.url, roles: ["logs"] as const,
      measured: { ...ETHEREUM.rpcs.find(({ roles }) => roles.includes("logs"))!.measured, maxLogsRangeByDenseTopic: script.range ?? 4 },
    })),
  };
  const pool = createRpcPool({
    config, defaultMaxRequestsPerSecond: Infinity, now: () => 0,
    log: { warn: (message) => warnings.push(message) },
    createClient: (url, instrument) => {
      const script = scripts.find((candidate) => candidate.url === url)!;
      let index = 0;
      let current: Answer;
      return {
        getLogs: (parameters: { fromBlock: bigint; toBlock: bigint }) => {
          const answer = script.answers[Math.min(index++, script.answers.length - 1)]!;
          current = answer;
          return instrument("eth_getLogs", async () => {
            calls.push({ url, from: parameters.fromBlock, to: parameters.toBlock });
            if (answer.logs instanceof Error) throw answer.logs;
            return answer.logs ?? [];
          });
        },
        getBlockNumber: () => {
          const answer = current;
          return instrument("eth_blockNumber", async () => {
            await answer.waitForHead;
            if (answer.head instanceof Error) throw answer.head;
            return answer.head ?? 1_000n;
          });
        },
      } as unknown as EndpointClient;
    },
  });
  const source: LogSource = preparePage
    ? new RangeLogSource({ pool, config, preparePage })
    : new JournalLogSource({ pool, config, tracker: { headers: () => headers } });
  return { source, pool, calls, warnings, setHeaders: (value: readonly BlockHeader[]) => { headers = value; } };
}

function firstPage(source: LogSource, parameters = request): Promise<LogPage> {
  return source.page(parameters);
}

async function rejectedPage(source: LogSource, parameters = request): Promise<RpcError> {
  let returned: LogPage | undefined;
  let failure: unknown;
  try {
    returned = await source.page(parameters);
  } catch (error) { failure = error; }
  expect(returned).toBeUndefined();
  expect(failure).toBeInstanceOf(RpcError);
  if (!(failure instanceof RpcError)) throw new Error("Expected RpcError");
  return failure;
}

function validationCause(error: Error): PageValidationError {
  let cause: unknown = error;
  while (cause instanceof Error) {
    if (cause instanceof PageValidationError) return cause;
    cause = cause.cause;
  }
  throw new Error("Missing PageValidationError cause");
}

describe("validated state log source", () => {
  it("returns sorted logs and contiguous empty pages", async () => {
    const early = entry(100n, 1);
    const late = entry(101n, 0);
    const t = harness([{ url: "a", range: 2, answers: [{ logs: [late, early] }, {}] }]);
    const first = await t.source.page(request);
    const second = await t.source.page({ ...request, fromBlock: first.to + 1n });
    expect([first, second]).toEqual([{ from: 100n, to: 101n, logs: [early, late] }, { from: 102n, to: 103n, logs: [] }]);
    expect(t.pool.stats()[0]!.errorsByKind).toEqual({});
  });

  for (const bad of [
    { name: "malformed", logs: [{ ...entry(), removed: true }] },
    { name: "inconsistent", logs: [entry(), entry()] },
  ]) it(`retries a ${bad.name} page from the same start using the next endpoint's cap`, async () => {
    const t = harness([
      { url: "a", answers: [{ logs: bad.logs }] },
      { url: "b", range: 2, answers: [{ logs: [entry()] }] },
    ]);
    expect(await firstPage(t.source)).toEqual({ from: 100n, to: 101n, logs: [entry()] });
    expect(t.calls).toEqual([{ url: "a", from: 100n, to: 103n }, { url: "b", from: 100n, to: 101n }]);
    expect(t.pool.stats().map((endpoint) => endpoint.errorsByKind)).toEqual([{ "invalid-response": 1 }, {}]);
  });

  it("penalizes repeated validation failures despite successful RPC batch members", async () => {
    const t = harness([
      { url: "a", answers: [{ logs: [entry(), entry()] }] },
      { url: "b", answers: [{ logs: [entry()] }] },
    ]);
    for (let attempt = 0; attempt < 4; attempt++) await firstPage(t.source);
    expect(t.calls.map(({ url }) => url)).toEqual(["a", "b", "a", "b", "a", "b", "b"]);
    expect(t.pool.stats()[0]).toMatchObject({ errorsByKind: { "invalid-response": 3 }, coolingDownUntil: 5_000 });
    expect(t.warnings).toHaveLength(1);
  });

  it("retains the reason and coordinates when all endpoints return invalid pages", async () => {
    const bad = { ...entry(100n, 7), removed: true };
    const t = harness([{ url: "a", answers: [{ logs: [bad] }] }, { url: "b", answers: [{ logs: [bad] }] }]);
    const failure = await rejectedPage(t.source);
    expect(failure.kind).toBe("invalid-response");
    expect(validationCause(failure)).toMatchObject({ reason: "malformed", coordinates: { blockNumber: 100n, transactionIndex: 0, logIndex: 7 } });
    expect(t.calls.map(({ url }) => url)).toEqual(["a", "b"]);
  });

  it("does not release a valid fallback page after a journal mismatch", async () => {
    const t = harness([
      { url: "a", answers: [{ logs: [entry(100n, 0, "fork")] }] },
      { url: "b", answers: [{ logs: [entry()] }] },
    ]);
    for (let attempt = 0; attempt < 4; attempt++) {
      const failure = await rejectedPage(t.source);
      expect(failure.kind).toBe("head-moved");
      expect(validationCause(failure).reason).toBe("journal-mismatch");
    }
    expect(t.calls.map(({ url }) => url)).toEqual(["a", "b", "a", "b", "a", "b", "a", "b"]);
    expect(t.pool.stats().map((endpoint) => endpoint.coolingDownUntil)).toEqual([null, null]);
    expect(t.pool.stats().map((endpoint) => endpoint.errorsByKind)).toEqual([{ "journal-mismatch": 4 }, {}]);
    expect(t.warnings).toEqual([]);
  });

  it("can resume from the same block after the caller refreshes the journal", async () => {
    const logs = [entry(100n, 0, "fork")];
    const t = harness([{ url: "a", answers: [{ logs }] }, { url: "b", answers: [{ logs }] }]);
    expect((await rejectedPage(t.source)).kind).toBe("head-moved");
    t.setHeaders([header(100n, "fork")]);
    expect((await firstPage(t.source)).logs).toEqual(logs);
    expect(t.calls.map(({ from }) => from)).toEqual([100n, 100n, 100n]);
  });

  it("requests a fresh head when no alternative endpoint exists", async () => {
    const t = harness([{ url: "a", answers: [{ logs: [entry(100n, 0, "fork")] }] }]);
    expect((await rejectedPage(t.source)).kind).toBe("head-moved");
    expect(t.calls).toHaveLength(1);
    expect(t.pool.stats()[0]!.coolingDownUntil).toBeNull();
  });

  it("still requests a fresh head when the alternative endpoint is unavailable", async () => {
    const t = harness([
      { url: "a", answers: [{ logs: [entry(100n, 0, "fork")] }] },
      { url: "b", answers: [{ logs: new Error("fetch failed") }] },
    ]);
    expect((await rejectedPage(t.source)).kind).toBe("head-moved");
    expect(t.pool.stats().map((endpoint) => endpoint.errorsByKind)).toEqual([{ "journal-mismatch": 1 }, { transient: 1 }]);
  });

  it("keeps terminal failures terminal even after a journal mismatch", async () => {
    const terminal = new RpcError("stream cannot progress", { method: "eth_getLogs", knownKind: "stuck-stream" });
    const t = harness([
      { url: "a", answers: [{ logs: [entry(100n, 0, "fork")] }] },
      { url: "b", answers: [{ logs: terminal }] },
      { url: "c", answers: [{}] },
    ]);
    expect(await rejectedPage(t.source)).toBe(terminal);
    expect(t.calls.map(({ url }) => url)).toEqual(["a", "b"]);
  });

  it("does not retry programming errors or count them against the endpoint", async () => {
    const cause = new PageValidationError("range", "wrong page range");
    const t = harness([{ url: "a", answers: [{}] }, { url: "b", answers: [{}] }], () => {
      throw new RpcError(cause.message, { method: "eth_getLogs", knownKind: "invalid-request", cause });
    });
    const failure = await rejectedPage(t.source);
    expect(failure.kind).toBe("invalid-request");
    expect(failure.cause).toBe(cause);
    expect(t.calls.map(({ url }) => url)).toEqual(["a"]);
    expect(t.pool.stats()[0]!.errorsByKind).toEqual({});
  });

  it("treats an unexpected preparation exception as a local error", async () => {
    const cause = new TypeError("bug in preparation");
    const t = harness([{ url: "a", answers: [{}] }, { url: "b", answers: [{}] }], () => { throw cause; });
    const failure = await rejectedPage(t.source);
    expect(failure.kind).toBe("invalid-request");
    expect(failure.cause).toBe(cause);
    expect(t.calls).toHaveLength(1);
    expect(t.pool.stats()[0]!.errorsByKind).toEqual({});
  });

  it("rejects an invalid request before sending RPCs", async () => {
    const t = harness([{ url: "a", answers: [{}] }]);
    expect((await rejectedPage(t.source, { ...request, toBlock: 99n })).kind).toBe("invalid-request");
    expect(t.calls).toEqual([]);
  });

  it("does not grow the range on rejected pages", async () => {
    const limit = new RpcError("too many results", { method: "eth_getLogs" });
    const t = harness([
      { url: "a", range: 8, answers: [{ logs: limit }, {}, {}, { logs: [entry(), entry()] }, {}, {}] },
      { url: "b", range: 4, answers: [{}] },
    ]);
    for (let attempt = 0; attempt < 5; attempt++) await firstPage(t.source, { ...request, toBlock: 120n });
    expect(t.calls.filter(({ url }) => url === "a").map(({ from, to }) => to - from + 1n)).toEqual([8n, 4n, 4n, 4n, 4n, 4n]);
  });

  it("waits for the other batch member before failing over on validation", async () => {
    let release!: () => void;
    const waitForHead = new Promise<void>((resolve) => { release = resolve; });
    const t = harness([
      { url: "a", answers: [{ logs: [entry(), entry()], waitForHead }] },
      { url: "b", answers: [{}] },
    ]);
    const pending = firstPage(t.source);
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(t.calls.map(({ url }) => url)).toEqual(["a"]);
    } finally { release(); }
    await pending;
    expect(t.calls.map(({ url }) => url)).toEqual(["a", "b"]);
  });

  it("keeps transport timeout strikes despite successful head responses", async () => {
    const timeout = new RpcError("request timed out", { method: "eth_getLogs" });
    const t = harness([{ url: "a", answers: [{ logs: timeout }] }, { url: "b", answers: [{}] }]);
    for (let attempt = 0; attempt < 4; attempt++) await firstPage(t.source);
    expect(t.pool.stats()[0]).toMatchObject({ errorsByKind: { timeout: 3 }, coolingDownUntil: 5_000 });
    expect(t.calls.filter(({ url }) => url === "a").map(({ from, to }) => to - from + 1n)).toEqual([4n, 2n, 1n]);
  });
});
