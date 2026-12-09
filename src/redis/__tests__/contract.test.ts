import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { changesKey, epochKey, headKey, parseChange, parseEpoch, parseHead, parsePool, poolKey, poolMatch } from "../contract";

const token = { address: "0x01", decimals: 18, symbol: null };
const base = { v: 1, chain: "ETH", stream: "v2", id: "0xaa", protocol: "uniswap", token0: token, token1: token, block: 9 };
const v2 = { ...base, family: "v2", factory: "0xfa", reserve0: "1", reserve1: "2", feeBps: 30 };
const ticks = { sqrtPriceX96: "1", tick: -5, liquidity: "0", tickSpacing: 60, band: { lower: -120, upper: 120 }, ticks: [[-60, "-7"]] };
const v3 = { ...base, ...ticks, stream: "v3", family: "v3", factory: "0xfa", fee: 3000 };
const v4 = { ...base, ...ticks, stream: "v4:0xma", family: "v4", poolManager: "0xma", hooks: "0x0000000000000000000000000000000000000000", lpFee: 3000, protocolFee: 0 };

describe("dex:v3 contract", () => {
  it("imports nothing, so a consumer can copy it", () => {
    expect(readFileSync(join(import.meta.dir, "../contract.ts"), "utf8")).not.toMatch(/^import /m);
  });

  it("names its keys", () => {
    expect(epochKey("ETH")).toBe("dex:v3:epoch:ETH");
    expect(changesKey("ETH")).toBe("dex:v3:changes:ETH");
    expect(headKey("ETH", "v2")).toBe("dex:v3:head:ETH:v2");
    expect(poolKey("ETH", "v4:0xma", "0xaa")).toBe("dex:v3:pool:ETH:v4:0xma:0xaa");
    expect(poolMatch("ETH")).toBe("dex:v3:pool:ETH:*");
  });

  it("reads each family's record back", () => {
    for (const record of [v2, v3, v4]) expect(parsePool(JSON.stringify(record))).toEqual(record as never);
  });

  it("refuses what is missing, foreign or malformed", () => {
    const refused: unknown[] = [
      null, "x", [], { ...v2, v: 2 }, { ...v2, reserve0: 1 }, { ...v2, reserve0: "-1" }, { ...v2, reserve0: "0x1" }, { ...v2, feeBps: undefined },
      { ...v2, token0: { address: "0x01" } }, { ...v2, family: "v5" }, { ...v3, fee: undefined }, { ...v3, band: undefined }, { ...v3, ticks: undefined },
      { ...v4, protocolFee: undefined }, { ...v4, sqrtPriceX96: undefined }, { ...v4, hooks: undefined },
    ];
    for (const value of refused) expect(parsePool(JSON.stringify(value))).toBeNull();
    expect(parsePool(null)).toBeNull();
    expect(parsePool("{")).toBeNull();
  });

  it("reads epochs, heads and changes, and refuses others", () => {
    const head = { v: 1, epoch: 5, stream: "v2", block: 9, hash: "0x01", blockTime: null, publishedAt: 7, pools: 3 };
    expect(parseHead(JSON.stringify(head))).toEqual(head);
    expect(parseHead(JSON.stringify({ ...head, epoch: undefined }))).toBeNull();
    expect(parseEpoch(JSON.stringify({ v: 1, epoch: 5, startedAt: 5 }))).toEqual({ v: 1, epoch: 5, startedAt: 5 });
    expect(parseEpoch(JSON.stringify({ v: 2, epoch: 5, startedAt: 5 }))).toBeNull();
    const step = { v: 1, epoch: 5, seq: 1, kind: "step", stream: "v2", block: 9, changed: ["0xaa"], removed: [] };
    expect(parseChange(JSON.stringify(step))).toEqual(step as never);
    expect(parseChange(JSON.stringify({ v: 1, epoch: 5, seq: 0, kind: "reset" }))).toEqual({ v: 1, epoch: 5, seq: 0, kind: "reset" });
    for (const value of [{ ...step, seq: undefined }, { ...step, changed: undefined }, { ...step, kind: "other" }]) expect(parseChange(JSON.stringify(value))).toBeNull();
  });
});
