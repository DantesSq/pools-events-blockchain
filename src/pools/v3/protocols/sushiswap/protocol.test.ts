import { describe, expect, it } from "bun:test";
import { getAbiItem, type Address } from "viem";
import { v3VenueBySourceId } from "../registry";
import { UNISWAP_V3_ETH } from "../uniswap/chains/ethereum";
import { UNISWAP_V3 } from "../uniswap/protocol";
import { SUSHISWAP_V3_ROUTER_ABI } from "./abi";
import { SUSHISWAP_V3_ETH } from "./chains/ethereum";
import { SUSHISWAP_V3 } from "./protocol";

const WETH: Address = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

describe("SushiSwap v3", () => {
  it("is resolved by its own factory on ETH, beside Uniswap's", () => {
    expect(v3VenueBySourceId("ETH", SUSHISWAP_V3_ETH.factory.toLowerCase())?.protocol).toBe(SUSHISWAP_V3);
    expect(v3VenueBySourceId("ETH", UNISWAP_V3_ETH.factory.toLowerCase())?.protocol).toBe(UNISWAP_V3);
  });

  it("derives the pool the factory's getPool returned on 2026-12-09", () => {
    expect(SUSHISWAP_V3.poolAddress(SUSHISWAP_V3_ETH, USDC, WETH, 3000)).toBe("0x763d3b7296e7C9718AD5B058aC2692A19E5b3638");
  });

  it("reads its pools with Uniswap's events and decoders, so one v3 log query serves both", () => {
    expect(SUSHISWAP_V3.events).toBe(UNISWAP_V3.events);
    expect(SUSHISWAP_V3.poolEventDecoders).toBe(UNISWAP_V3.poolEventDecoders);
    expect(SUSHISWAP_V3.decodePoolCreated).toBe(UNISWAP_V3.decodePoolCreated);
  });

  it("swaps through the original SwapRouter: the deadline in the struct, multicall without one", () => {
    expect(SUSHISWAP_V3.routerKind).toBe("swap-router");
    expect(SUSHISWAP_V3.abis.router).toBe(SUSHISWAP_V3_ROUTER_ABI);
    const exactInput = getAbiItem({ abi: SUSHISWAP_V3_ROUTER_ABI, name: "exactInputSingle" });
    expect(exactInput.inputs[0].components.map(({ name }) => name)).toContain("deadline");
    const multicall = getAbiItem({ abi: SUSHISWAP_V3_ROUTER_ABI, name: "multicall" });
    expect(multicall.inputs.map(({ type }) => type)).toEqual(["bytes[]"]);
  });
});
