import { describe, expect, it } from "bun:test";
import { parseAbi, type Address, type Hex } from "viem";
import { getChainConfig } from "@/chains";
import type { ChainConfig, RpcEndpoint } from "@/chains/types";
import type { EndpointClient } from "../endpoint-client";
import { RpcError } from "../errors";
import { multicallAt } from "../multicall";
import { createRpcPool } from "../pool";

const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const AT = { number: 100n, hash: `0x${"11".repeat(32)}` as Hex };
const ABI = parseAbi(["function balanceOf(address) view returns (uint256)"]);

function makeContracts(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    address: `0x${(i + 1).toString(16).padStart(40, "0")}` as Address,
    abi: ABI,
    functionName: "balanceOf" as const,
    args: [`0x${(i + 1000).toString(16).padStart(40, "0")}` as Address] as const,
  }));
}

function makeConfig(endpoints: { url: string; maxMulticallCalls?: number }[], maxReadsInFlight?: number): ChainConfig {
  const base = getChainConfig("ETH");
  const rpcs: RpcEndpoint[] = endpoints.map(({ url, maxMulticallCalls }) => ({
    url,
    roles: ["state"],
    maxRequestsPerSecond: 100,
    measured: {
      probedAt: "2026-12-22",
      supportsBatch: true,
      archive: true,
      recentState: true,
      supportsLogsByBlockHash: true,
      maxLogsRangeByAddress: 1000,
      maxLogsRangeBySparseTopic: 1000,
      maxLogsRangeByDenseTopic: 1000,
      maxMulticallCalls,
    },
  }));
  return { ...base, rpcs, maxReadsInFlight };
}

/** Three endpoints of 3 calls a page, each answering after a few real milliseconds with every call's own index. */
function slowPool(maxReadsInFlight?: number) {
  const inFlight = { now: 0, most: 0 };
  const pages: number[] = [];
  const pool = createRpcPool({
    config: makeConfig(["a", "b", "c"].map((name) => ({ url: `https://rpc-${name}.test`, maxMulticallCalls: 3 })), maxReadsInFlight),
    log: { warn: () => {} },
    createClient: () => ({
      multicall: async ({ contracts }: { contracts: readonly { address: Address }[] }) => {
        pages.push(parseInt(contracts[0]!.address.slice(2), 16));
        inFlight.now += 1;
        inFlight.most = Math.max(inFlight.most, inFlight.now);
        await Bun.sleep(3);
        inFlight.now -= 1;
        return contracts.map((c) => ({ status: "success" as const, result: BigInt(parseInt(c.address.slice(2), 16)) }));
      },
    }) as unknown as EndpointClient,
  });
  return { pool, inFlight, pages };
}

const inOrder = (count: number) => Array.from({ length: count }, (_, i) => BigInt(i + 1));
const results = (answers: readonly { status: string; result?: unknown }[]) => answers.map((r) => (r.status === "success" ? r.result : -1n));

describe("multicallAt, one page at a time unless asked otherwise", () => {
  it("sends the pages one after the other, in order", async () => {
    const t = slowPool();
    const res = await multicallAt(t.pool, MULTICALL3, makeContracts(15), AT);
    expect(t.inFlight.most).toBe(1);
    expect(t.pages).toEqual([1, 4, 7, 10, 13]);
    expect(results(res)).toEqual(inOrder(15));
  });

  it("shares the one place among reads asked together, as four families do at a start", async () => {
    const t = slowPool();
    const reads = await Promise.all([0, 1, 2, 3].map(() => multicallAt(t.pool, MULTICALL3, makeContracts(9), AT)));
    expect(t.inFlight.most).toBe(1);
    expect(t.pages).toHaveLength(12);
    for (const res of reads) expect(results(res)).toEqual(inOrder(9));
  });

  it("asked for three pages together, still sends one at a time while the chain allows one read in flight", async () => {
    const t = slowPool();
    const res = await multicallAt(t.pool, MULTICALL3, makeContracts(15), AT, { concurrency: 3 });
    expect(t.inFlight.most).toBe(1);
    expect(results(res)).toEqual(inOrder(15));
  });
});

describe("multicallAt bounded concurrent pagination", () => {
  it("returns empty without calling the pool when contracts is empty", async () => {
    let calls = 0;
    const pool = createRpcPool({
      config: makeConfig([{ url: "https://rpc-a.test", maxMulticallCalls: 4 }]),
      log: { warn: () => {} },
      createClient: () => ({
        multicall: async () => { calls++; return []; },
      }) as unknown as EndpointClient,
    });

    const res = await multicallAt(pool, MULTICALL3, [], AT);
    expect(res).toEqual([]);
    expect(calls).toBe(0);
  });

  it("fans out pages concurrently up to the concurrency limit and preserves exact result order", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const perEndpoint = new Map<string, number>();

    const config = makeConfig([
      { url: "https://rpc-a.test", maxMulticallCalls: 3 },
      { url: "https://rpc-b.test", maxMulticallCalls: 3 },
      { url: "https://rpc-c.test", maxMulticallCalls: 3 },
    ], 3);

    const pool = createRpcPool({
      config,
      log: { warn: () => {} },
      createClient: (url) => ({
        multicall: async ({ contracts }: { contracts: readonly { address: Address }[] }) => {
          perEndpoint.set(url, (perEndpoint.get(url) ?? 0) + 1);
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          // Make earlier slices finish slower than later ones to verify index-order preservation.
          const firstIdx = parseInt(contracts[0]!.address.slice(2), 16);
          await Bun.sleep(firstIdx === 1 ? 30 : 5);
          inFlight--;
          return contracts.map((c) => ({ status: "success" as const, result: BigInt(parseInt(c.address.slice(2), 16)) }));
        },
      }) as unknown as EndpointClient,
    });

    const contracts = makeContracts(15); // 5 pages of 3
    const res = await multicallAt(pool, MULTICALL3, contracts, AT, { concurrency: 3 });

    expect(maxInFlight).toBe(3);
    expect(perEndpoint.size).toBe(3);
    expect(res.map((r) => (r.status === "success" ? r.result : -1n))).toEqual(
      Array.from({ length: 15 }, (_, i) => BigInt(i + 1)),
    );
  });

  it("handles heterogeneous maxMulticallCalls and re-slices cleanly when failing over from a large cap to a smaller cap", async () => {
    const seenAddresses = new Map<string, number>();
    let endpointAFailed = false;

    const config = makeConfig([
      { url: "https://large.test", maxMulticallCalls: 6 },
      { url: "https://small.test", maxMulticallCalls: 2 },
    ], 3);

    const pool = createRpcPool({
      config,
      log: { warn: () => {} },
      retryWaitMaxMs: 0,
      createClient: (url, instrument) => ({
        multicall: ({ contracts }: { contracts: readonly { address: Address }[] }) =>
          instrument("eth_call", async () => {
            if (url === "https://large.test" && !endpointAFailed) {
              endpointAFailed = true;
              expect(contracts.length).toBe(6);
              throw new RpcError("transient boom", { method: "eth_call", knownKind: "timeout" });
            }
            if (url === "https://small.test") {
              // Small endpoint must NEVER receive more than its cap of 2!
              expect(contracts.length).toBeLessThanOrEqual(2);
            }
            for (const c of contracts) {
              seenAddresses.set(c.address, (seenAddresses.get(c.address) ?? 0) + 1);
            }
            return contracts.map((c) => ({ status: "success" as const, result: BigInt(parseInt(c.address.slice(2), 16)) }));
          }),
      }) as unknown as EndpointClient,
    });

    const contracts = makeContracts(10);
    const res = await multicallAt(pool, MULTICALL3, contracts, AT, { concurrency: 3 });

    // Every contract was read exactly once with zero duplicates and zero drops.
    expect(seenAddresses.size).toBe(10);
    for (const count of seenAddresses.values()) expect(count).toBe(1);
    expect(res.map((r) => (r.status === "success" ? r.result : -1n))).toEqual(
      Array.from({ length: 10 }, (_, i) => BigInt(i + 1)),
    );
  });

  it("fails fast and stops claiming remaining pages when one page permanently fails", async () => {
    let issued = 0;
    const config = makeConfig([{ url: "https://only.test", maxMulticallCalls: 2 }], 2);
    const pool = createRpcPool({
      config,
      log: { warn: () => {} },
      retryWaitMaxMs: 0,
      createClient: (_url, instrument) => ({
        multicall: ({ contracts }: { contracts: readonly { address: Address }[] }) =>
          instrument("eth_call", async () => {
            issued++;
            await Bun.sleep(5);
            if (contracts[0]!.address === makeContracts(1)[0]!.address) {
              throw new RpcError("bad request", { method: "eth_call", knownKind: "invalid-request" });
            }
            return contracts.map(() => ({ status: "success" as const, result: 1n }));
          }),
      }) as unknown as EndpointClient,
    });

    // 20 contracts = 10 pages of 2; with concurrency 2, page 0 fails and remaining pages should not all run.
    await expect(multicallAt(pool, MULTICALL3, makeContracts(20), AT, { concurrency: 2 })).rejects.toThrow("bad request");
    expect(issued).toBeLessThanOrEqual(3);
  });
});
