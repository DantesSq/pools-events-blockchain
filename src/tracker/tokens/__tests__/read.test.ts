import { describe, expect, it } from "bun:test";
import { erc20Abi_bytes32, stringToHex, toHex, type Address } from "viem";
import { RpcError } from "../../providers/errors";
import { branch, chainHarness, type MulticallQuery } from "../../state/__tests__/fixtures/chain";
import { readTokenMetadata } from "../read";

type Token = { decimals?: unknown; symbol?: string; bytes32?: string };
type Call = MulticallQuery["contracts"][number] & { abi: unknown };

const token = (n: number): Address => toHex(n, { size: 20 });
const success = (result: unknown) => ({ status: "success", result });
const failure = { status: "failure", error: new Error("execution reverted") };

const chain = branch(12);
const at = chain[12]!;

function answer(tokens: ReadonlyMap<Address, Token>, call: Call) {
  const held = tokens.get(call.address);
  if (call.functionName === "decimals") return held?.decimals === undefined ? failure : success(held.decimals);
  if (call.abi === erc20Abi_bytes32) return held?.bytes32 === undefined ? failure : success(stringToHex(held.bytes32, { size: 32 }));
  return held?.symbol === undefined ? failure : success(held.symbol);
}

/** answers every multicall from `tokens`; a request holding a `bomb` and more than one token fails as a whole */
function harness(tokens: ReadonlyMap<Address, Token>, bombs: readonly Address[] = []) {
  const t = chainHarness(chain, { maxMulticallCalls: 256 });
  t.onMulticall((query) => {
    const asked = new Set(query.contracts.map(({ address }) => address));
    if (asked.size > 1 && bombs.some((bomb) => asked.has(bomb))) throw new Error("out of gas");
    return query.contracts.map((call) => answer(tokens, call as Call));
  });
  return t;
}

describe("token metadata", () => {
  it("reads decimals and symbols together, pinned to the block", async () => {
    const t = harness(new Map([[token(1), { decimals: 18, symbol: "WETH" }], [token(2), { decimals: 6, symbol: "USDC" }]]));
    const reads = await readTokenMetadata(t.pool, t.config.multicall3, [token(1), token(2)], at);
    expect(reads).toEqual({ found: new Map([[token(1), { decimals: 18, symbol: "WETH" }], [token(2), { decimals: 6, symbol: "USDC" }]]), unreadable: [] });
    expect(t.multicallCalls.map(({ blockNumber, contracts }) => [blockNumber, contracts])).toEqual([[12n, 4]]);
  });

  it("asks for nothing when there is nothing to ask", async () => {
    const t = harness(new Map());
    expect(await readTokenMetadata(t.pool, t.config.multicall3, [], at)).toEqual({ found: new Map(), unreadable: [] });
    expect(t.multicallCalls).toEqual([]);
  });

  it("reads an old token's bytes32 symbol, and keeps a token that has none", async () => {
    const t = harness(new Map<Address, Token>([
      [token(1), { decimals: 18, symbol: "WETH" }],
      [token(2), { decimals: 18, bytes32: "MKR" }],
      [token(3), { decimals: 8 }],
    ]));
    const { found, unreadable } = await readTokenMetadata(t.pool, t.config.multicall3, [token(1), token(2), token(3)], at);
    expect(found.get(token(2))).toEqual({ decimals: 18, symbol: "MKR" });
    expect(found.get(token(3))).toEqual({ decimals: 8, symbol: null });
    expect(found.size).toBe(3);
    expect(unreadable).toEqual([]);
  });

  it("asks a token that failed in company again alone before calling it unreadable", async () => {
    const t = harness(new Map([[token(1), { decimals: 18, symbol: "WETH" }]]));
    // in the first request the calls after a contract that took all the gas fail too
    let first = true;
    t.onMulticall((query) => {
      if (!first) return query.contracts.map((call) => answer(new Map([[token(1), { decimals: 18, symbol: "WETH" }]]), call as Call));
      first = false;
      return query.contracts.map(() => failure);
    });
    const reads = await readTokenMetadata(t.pool, t.config.multicall3, [token(1), token(2)], at);
    expect(reads).toEqual({ found: new Map([[token(1), { decimals: 18, symbol: "WETH" }]]), unreadable: [token(2)] });
  });

  it("splits a request that fails as a whole until the token behind it is alone", async () => {
    const tokens = new Map(Array.from({ length: 8 }, (_, i) => [token(i + 1), { decimals: 18, symbol: `T${i + 1}` }] as const));
    tokens.delete(token(6));
    const t = harness(tokens, [token(6)]);
    const reads = await readTokenMetadata(t.pool, t.config.multicall3, Array.from({ length: 8 }, (_, i) => token(i + 1)), at);
    expect([...reads.found.keys()].sort()).toEqual([...tokens.keys()].sort());
    expect(reads.unreadable).toEqual([token(6)]);
    // 8 fail, 4 fail, 2 fail, and then 4, 2, 1 and the one behind it
    expect(t.multicallCalls.length).toBe(7);
  });

  it("does not take decimals no token has", async () => {
    for (const decimals of [37, 1e18, -1, 1.5]) {
      const t = harness(new Map([[token(1), { decimals, symbol: "ODD" }]]));
      expect((await readTokenMetadata(t.pool, t.config.multicall3, [token(1)], at)).unreadable).toEqual([token(1)]);
    }
    const t = harness(new Map([[token(1), { decimals: 0, symbol: "NONE" }]]));
    expect((await readTokenMetadata(t.pool, t.config.multicall3, [token(1)], at)).found.get(token(1))).toEqual({ decimals: 0, symbol: "NONE" });
  });

  it("cleans a symbol of control characters and bounds its length", async () => {
    const t = harness(new Map<Address, Token>([
      [token(1), { decimals: 18, symbol: " A\u0000B\n\u202E " }],
      [token(2), { decimals: 18, symbol: "\u0000" }],
      [token(3), { decimals: 18, symbol: "x".repeat(500) }],
    ]));
    const { found } = await readTokenMetadata(t.pool, t.config.multicall3, [token(1), token(2), token(3)], at);
    expect([...found.values()].map(({ symbol }) => symbol)).toEqual(["AB", null, "x".repeat(32)]);
  });

  it("passes an endpoint's failure and a budget stop on, and calls no token unreadable for either", async () => {
    const limited = harness(new Map());
    limited.onMulticall(() => { throw new Error("rate limit"); });
    await expect(readTokenMetadata(limited.pool, limited.config.multicall3, [token(1), token(2)], at)).rejects.toMatchObject({ kind: "rate-limited" });

    // the runner's stop has the same kind as a contract's failure
    const stopped = harness(new Map());
    stopped.onMulticall(() => { throw new RpcError("Runner stopped: request-budget", { method: "runner", knownKind: "execution" }); });
    for (const asked of [[token(1), token(2)], [token(1)]]) {
      await expect(readTokenMetadata(stopped.pool, stopped.config.multicall3, asked, at)).rejects.toThrow("Runner stopped: request-budget");
    }
  });
});
