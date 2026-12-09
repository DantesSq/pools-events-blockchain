import { describe, expect, it } from "bun:test";
import type { Address } from "viem";
import { v3VenueBySourceId } from "../registry";
import { decodeUniswapV3Burn, decodeUniswapV3Mint } from "../uniswap/events";
import { PANCAKESWAP_V3_ETH } from "./chains/ethereum";
import { decodePancakeV3Swap } from "./events";
import { PANCAKESWAP_V3 } from "./protocol";

const WETH: Address = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const USDT: Address = "0xdAC17F958D2ee523a2206206994597C13D831ec7";

describe("PancakeSwap v3", () => {
  it("is resolved by its factory on ETH", () => {
    expect(v3VenueBySourceId("ETH", PANCAKESWAP_V3_ETH.factory.toLowerCase())?.protocol).toBe(PANCAKESWAP_V3);
  });

  it("derives, from its PoolDeployer, the pools the factory's getPool returned on 2026-12-09", () => {
    expect(PANCAKESWAP_V3.poolAddress(PANCAKESWAP_V3_ETH, USDC, WETH, 100)).toBe("0x1445F32D1A74872bA41f3D8cF4022E9996120b31");
    expect(PANCAKESWAP_V3.poolAddress(PANCAKESWAP_V3_ETH, USDT, USDC, 100)).toBe("0x04c8577958CcC170EB3d2CCa76F9d51bc6E42D8f");
    // from the factory instead, the address holds nothing
    const { deployer: _, ...fromFactory } = PANCAKESWAP_V3_ETH;
    expect(PANCAKESWAP_V3.poolAddress(fromFactory, USDC, WETH, 100)).not.toBe("0x1445F32D1A74872bA41f3D8cF4022E9996120b31");
  });

  it("has a 2500 tier spaced 50, and no 3000 tier", () => {
    expect(PANCAKESWAP_V3.poolKeys.map((tier) => PANCAKESWAP_V3.tickSpacingFor(tier))).toEqual([1, 10, 50, 200]);
    expect(() => PANCAKESWAP_V3.tickSpacingFor(3000)).toThrow("no 3000 tier");
  });

  it("reads the protocol fee as two shares of 10,000, and refuses a slot0 without it", () => {
    const slot0 = [2n ** 96n, 0, 0, 1, 1, 78_644_400, true];
    expect(PANCAKESWAP_V3.decodeProtocolFees(slot0)).toEqual({ token0: 0.12, token1: 0.12 });
    expect(PANCAKESWAP_V3.decodeProtocolFees([...slot0.slice(0, 5), 1200 | (3300 << 16), true])).toEqual({ token0: 0.12, token1: 0.33 });
    expect(() => PANCAKESWAP_V3.decodeProtocolFees(slot0.slice(0, 2))).toThrow("slot0[5] is missing");
  });

  it("decodes its own Swap, and Mint and Burn with Uniswap's decoders", () => {
    expect(PANCAKESWAP_V3.poolEventDecoders).toEqual({ swap: decodePancakeV3Swap, mint: decodeUniswapV3Mint, burn: decodeUniswapV3Burn });
  });
});
