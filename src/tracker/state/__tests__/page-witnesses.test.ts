import { describe, expect, it } from "bun:test";
import type { BlockRef } from "../../discovery/types";
import type { BlockHeader, LogPage } from "../../logs/types";
import type { RpcPool } from "../../providers/pool";
import { readPageWitnesses } from "../page-witnesses";
import { branch, chainHarness, hash } from "./fixtures/chain";

function read(t: { pool: RpcPool }, reorgDepth: number, page: LogPage, cursor: BlockRef, journal: readonly BlockHeader[], head: BlockRef) {
  return readPageWitnesses({ pool: t.pool, reorgDepth, page, cursor, journal, head });
}

describe("page witnesses", () => {
  it("uses retained headers for empty blocks without fetching them again", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    const known = chain.slice(9);
    expect(await read(t, 3, { from: 10n, to: 12n, logs: [] }, chain[9]!, known, chain[12]!)).toEqual({ end: chain[12]!, headers: known });
    expect(t.blockCalls).toEqual([]);
    expect(known).toEqual(chain.slice(9));
  });

  it("reads only the end header of a catch-up page no reorg can reach", async () => {
    const chain = branch(100);
    const t = chainHarness(chain);
    expect(await read(t, 3, { from: 2n, to: 80n, logs: [] }, chain[1]!, chain.slice(97), chain[100]!)).toEqual({ end: chain[80]!, headers: [chain[80]!] });
    expect(t.blockCalls.map(({ query }) => query.blockNumber)).toEqual([80n]);
  });

  it("witnesses the part of a large page that lies inside the reorg window", async () => {
    const chain = branch(100);
    const t = chainHarness(chain);
    expect(await read(t, 3, { from: 2n, to: 99n, logs: [] }, chain[1]!, [], chain[100]!)).toEqual({ end: chain[99]!, headers: chain.slice(97, 100) });
    expect(t.blockCalls[0]!.query).toMatchObject({ blockNumber: 99n });
    expect(t.blockCalls.slice(1).map(({ query }) => query.blockHash)).toEqual([chain[98]!.hash, chain[97]!.hash]);
    expect(t.blockCalls.every(({ query }) => query.blockTag === undefined)).toBe(true);
  });

  it("rejects a page beyond the poll's head", async () => {
    const chain = branch(12);
    await expect(read(chainHarness(chain), 3, { from: 10n, to: 12n, logs: [] }, chain[9]!, [], chain[11]!)).rejects.toMatchObject({ reason: "range" });
  });

  it("stops at the cursor rather than reading older undo history", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    const result = await read(t, 50, { from: 12n, to: 12n, logs: [] }, chain[11]!, [], chain[12]!);
    expect(result.headers).toEqual(chain.slice(11));
    expect(t.blockCalls).toHaveLength(2);
  });

  it("fails over when a parent is missing above the transport", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    t.endpoints[0]!.missing.add(chain[11]!.hash);
    expect((await read(t, 2, { from: 11n, to: 12n, logs: [] }, chain[10]!, [chain[12]!], chain[12]!)).headers).toEqual(chain.slice(10));
    expect(t.blockCalls.filter(({ query }) => query.blockHash === chain[11]!.hash).map(({ endpoint }) => endpoint)).toEqual([0, 1]);
    expect(t.pool.stats()[0]!.errorsByKind["behind-head"]).toBe(1);
  });

  it("rejects an incorrect parent response inside the pool and fails over", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    t.onBlock((endpoint, query) => endpoint === 0 && query.blockHash === chain[11]!.hash ? chain[10]! : undefined);
    expect((await read(t, 2, { from: 11n, to: 12n, logs: [] }, chain[10]!, [chain[12]!], chain[12]!)).headers).toEqual(chain.slice(10));
    expect(t.pool.stats()[0]!.errorsByKind["invalid-response"]).toBe(1);
  });

  it("rejects a tail that disagrees with the retained journal", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    const known = [chain[12]!, { ...chain[11]!, hash: hash("other parent") }];
    await expect(read(t, 2, { from: 11n, to: 12n, logs: [] }, chain[10]!, known, chain[12]!)).rejects.toMatchObject({ kind: "head-moved" });
    expect(t.blockCalls).toEqual([]);
  });

  it("rejects a tail that does not extend the state cursor", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    await expect(read(t, 2, { from: 11n, to: 12n, logs: [] }, { number: 10n, hash: hash("other cursor") }, chain.slice(10), chain[12]!))
      .rejects.toMatchObject({ kind: "head-moved" });
  });

  it("rejects noncontiguous ranges before issuing requests", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    await expect(read(t, 2, { from: 11n, to: 12n, logs: [] }, chain[9]!, [], chain[12]!)).rejects.toMatchObject({ reason: "range" });
    await expect(read(t, 2, { from: 10n, to: 9n, logs: [] }, chain[9]!, [], chain[12]!)).rejects.toMatchObject({ reason: "range" });
    expect(t.blockCalls).toEqual([]);
  });
});
