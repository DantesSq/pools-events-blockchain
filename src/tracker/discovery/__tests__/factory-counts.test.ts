import { describe, expect, it } from "bun:test";
import { ETHEREUM } from "@/chains/ethereum";
import { address } from "./creation-fixtures";
import type { RpcPool } from "../../providers/pool";
import { readFactoryCounts } from "../factory-counts";

const at = 100n;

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
    expect(await readFactoryCounts(t.pool, ETHEREUM, [address(1), address(2), address(3)], at)).toEqual([3n, 5n, 8n]);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.selector).toMatchObject({ role: "state", needsArchive: true });
    expect(t.calls[0]!.query).toMatchObject({ multicallAddress: ETHEREUM.multicall3, blockNumber: 100n, allowFailure: false });
    expect(t.calls[0]!.query.contracts.map((contract) => [contract.address, contract.functionName]))
      .toEqual([address(1), address(2), address(3)].map((factory) => [factory, "allPairsLength"]));
  });

  it("sends nothing without factories", async () => {
    const t = harness(() => []);
    expect(await readFactoryCounts(t.pool, ETHEREUM, [], at)).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it("rejects an answer with a different number of results", async () => {
    const t = harness(() => [3n]);
    await expect(readFactoryCounts(t.pool, ETHEREUM, [address(1), address(2)], at)).rejects.toMatchObject({ kind: "invalid-response" });
  });
});
