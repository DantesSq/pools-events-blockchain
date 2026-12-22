import { describe, expect, it } from "bun:test";
import { ARBITRUM } from "@/chains/arbitrum";
import { BASE } from "@/chains/base";
import { ETHEREUM } from "@/chains/ethereum";
import type { RpcPool } from "../../providers/pool";
import { readFactoryCounts } from "../factory-counts";
import { discoveryDeployments } from "../targets";

const at = 100n;
const v2Targets = (chain: "ETH" | "BASE" | "ARBITRUM") => discoveryDeployments(chain).filter(({ target }) => target.family === "v2").map(({ target }) => target);

function harness(answer: (contracts: number) => bigint[]) {
  const calls: { selector: unknown; query: { multicallAddress: string; blockNumber: bigint; allowFailure: boolean; contracts: { address: string; functionName: string }[] } }[] = [];
  const pool = { stats: () => [], async use(selector, work) {
    return work({
      multicall: async (query: (typeof calls)[number]["query"]) => { calls.push({ selector, query }); return answer(query.contracts.length); },
    } as never, {} as never);
  } } satisfies RpcPool;
  return { pool, calls };
}

describe("readFactoryCounts", () => {
  it("reads every factory's allPairsLength at the pin in one multicall, in order", async () => {
    const t = harness(() => [3n, 5n, 8n]);
    const targets = v2Targets("ETH");
    expect(targets.map(({ protocol }) => protocol)).toEqual(["uniswap", "pancakeswap", "sushiswap"]);
    expect(await readFactoryCounts(t.pool, ETHEREUM, targets, at)).toEqual([3n, 5n, 8n]);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.selector).toMatchObject({ role: "state", needsArchive: true });
    expect(t.calls[0]!.query).toMatchObject({ multicallAddress: ETHEREUM.multicall3, blockNumber: 100n, allowFailure: false });
    expect(t.calls[0]!.query.contracts.map((contract) => [contract.address, contract.functionName]))
      .toEqual(targets.map(({ sourceAddress }) => [sourceAddress, "allPairsLength"]));
  });

  it("asks a Solidly factory for allPoolsLength, in the multicall it shares with the others", async () => {
    const t = harness(() => [3n, 5n, 8n]);
    const targets = v2Targets("BASE");
    await readFactoryCounts(t.pool, BASE, targets, at);
    expect(t.calls[0]!.query.contracts.map((contract) => contract.functionName)).toEqual(["allPairsLength", "allPairsLength", "allPoolsLength"]);
    expect(targets.map(({ protocol }) => protocol)).toEqual(["uniswap", "sushiswap", "aerodrome"]);
  });

  it("asks allPoolsLength only for protocols that declare it: Ramses V2 and Camelot V2 on Arbitrum both use allPairsLength", async () => {
    const t = harness(() => [1n, 2n, 3n, 4n, 5n]);
    const targets = v2Targets("ARBITRUM");
    await readFactoryCounts(t.pool, ARBITRUM, targets, at);
    expect(targets.map(({ protocol }) => protocol)).toEqual(["uniswap", "pancakeswap", "sushiswap", "camelot", "ramses"]);
    expect(t.calls[0]!.query.contracts.map((contract) => contract.functionName))
      .toEqual(["allPairsLength", "allPairsLength", "allPairsLength", "allPairsLength", "allPairsLength"]);
  });

  it("sends nothing without factories", async () => {
    const t = harness(() => []);
    expect(await readFactoryCounts(t.pool, ETHEREUM, [], at)).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it("rejects an answer with a different number of results", async () => {
    const t = harness(() => [3n]);
    await expect(readFactoryCounts(t.pool, ETHEREUM, v2Targets("ETH"), at)).rejects.toMatchObject({ kind: "invalid-response" });
  });
});
