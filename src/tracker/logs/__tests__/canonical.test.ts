import { describe, expect, it } from "bun:test";
import { branch, chainHarness, hash } from "../../state/__tests__/fixtures/chain";
import { canonicalHeader, checkPin } from "../canonical";

describe("canonical header", () => {
  it("answers from the journal without a request", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    expect(await canonicalHeader(t.pool, 10n, chain.slice(9))).toBe(chain[10]!);
    expect(t.blockCalls).toEqual([]);
  });

  it("reads a height outside the journal from the network, once", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    expect(await canonicalHeader(t.pool, 5n, chain.slice(9))).toEqual(chain[5]!);
    expect(await canonicalHeader(t.pool, 12n)).toEqual(chain[12]!);
    expect(t.blockCalls.map(({ query }) => query.blockNumber)).toEqual([5n, 12n]);
  });

  it("fails over when an endpoint answers with another block", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    t.onBlock((endpoint, query) => endpoint === 0 && query.blockNumber === 5n ? chain[4]! : undefined);
    expect(await canonicalHeader(t.pool, 5n)).toEqual(chain[5]!);
    expect(t.blockCalls.map(({ endpoint }) => endpoint)).toEqual([0, 1]);
    expect(t.pool.stats()[0]!.errorsByKind).toEqual({ "behind-head": 1 });
  });

  it("fails when no endpoint has the block", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    await expect(canonicalHeader(t.pool, 13n, chain.slice(9))).rejects.toMatchObject({ kind: "behind-head" });
  });
});

describe("pin check", () => {
  it("accepts a pin the journal holds without a request", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    await checkPin(t.pool, chain[10]!, chain.slice(9));
    expect(t.blockCalls).toEqual([]);
  });

  it("rejects a pin the journal holds another block for, without a request", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    await expect(checkPin(t.pool, { number: 10n, hash: hash("orphan") }, chain.slice(9), "Census pin"))
      .rejects.toMatchObject({ kind: "head-moved", message: "Census pin 10 is no longer canonical" });
    expect(t.blockCalls).toEqual([]);
  });

  it("asks the network when given no journal", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    await checkPin(t.pool, chain[12]!);
    expect(t.blockCalls.map(({ query }) => query.blockNumber)).toEqual([12n]);
  });

  it("treats a changed block as head-moved, without failover or health penalty", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    await expect(checkPin(t.pool, { number: 12n, hash: hash("old head") })).rejects.toMatchObject({ kind: "head-moved" });
    expect(t.blockCalls).toHaveLength(1);
    expect(t.pool.stats().every((endpoint) => Object.keys(endpoint.errorsByKind).length === 0)).toBe(true);
  });
});
