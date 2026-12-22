import { describe, expect, it } from "bun:test";
import type { Address } from "viem";
import { RAMSES_V2_CL, RAMSES_V3 } from "./protocol";

const WETH: Address = "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1";
const USDC: Address = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const USDC_E: Address = "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8";
const WSTETH: Address = "0x5979D7b546E38E414F7E9822514be443A4800529";

describe("Ramses V2 CL & V3 CL protocol descriptors", () => {
  it("RAMSES_V2_CL maps all 6 Arbitrum fee tiers and decodes uint8 nibble protocol fees", () => {
    expect(RAMSES_V2_CL.feeMutability).toBe("mutable");
    expect(RAMSES_V2_CL.feeReadMethod).toBe("currentFee");
    expect(RAMSES_V2_CL.poolKeys.map((k) => [k, RAMSES_V2_CL.tickSpacingFor(k)])).toEqual([
      [50, 1], [100, 1], [250, 5], [500, 10], [3000, 60], [10000, 200],
    ]);
    expect(() => RAMSES_V2_CL.tickSpacingFor(2500)).toThrow("no 2500 tier");
    expect(RAMSES_V2_CL.decodeProtocolFees([0n, 0, 0, 0, 0, 0x88, true])).toEqual({ token0: 0.8, token1: 0.8 });
    expect(() => RAMSES_V2_CL.decodeProtocolFees([0n, 0, 0, 0])).toThrow("slot0[5] is missing");
  });

  it("RAMSES_V3 derives live Arbitrum pools from RamsesV3PoolDeployer using int24 tickSpacing", () => {
    const dep = RAMSES_V3.chains.ARBITRUM![0]!;
    expect(RAMSES_V3.poolKeyKind).toBe("tickSpacing");
    expect(RAMSES_V3.feeMutability).toBe("mutable");
    expect(RAMSES_V3.feeReadMethod).toBe("fee");
    expect(RAMSES_V3.poolAddress(dep, USDC, USDC_E, 1)).toBe("0xA53D33E543A3831C49e10CF5f97F12bc754F77C8");
    expect(RAMSES_V3.poolAddress(dep, WETH, USDC, 100)).toBe("0xA9e604D04b959b973E306103DD4C5312BF2c7f9E");
    expect(RAMSES_V3.poolAddress(dep, WETH, WSTETH, 1)).toBe("0x3BC00E782BF29bc11668F477A8FB139829F0c2b3");
    expect(RAMSES_V3.decodeProtocolFees([0n, 0, 0, 0, 0, 50_000, true])).toEqual({ token0: 0.5, token1: 0.5 });
    expect(() => RAMSES_V3.tickSpacingFor(60)).toThrow("no tickSpacing 60");
  });
});
