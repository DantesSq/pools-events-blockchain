import { describe, expect, it } from "bun:test";
import type { Address } from "viem";
import { algebraVenueBySourceId, resolveAlgebraVenue } from "../protocols/registry";

const WPOL: Address = "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270";
const WETH: Address = "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619";
const USDC_E: Address = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
const USDC: Address = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
const USDT: Address = "0xc2132D05D31c914a87C6611C10748AEb04B58e8F";
const WBTC: Address = "0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6";

describe("QuickSwap V3 (Algebra v1.8) on Polygon", () => {
  it("resolves QuickSwap V3 with v1.8 compressed-bitmap configuration", () => {
    const venue = resolveAlgebraVenue("quickswap-v3", "POLYGON");
    expect(venue.protocol.variant).toBe("v1.8");
    expect(venue.protocol.tickStepMode).toBe("compressed");
    expect(venue.deployment.deployBlock).toBe(32_610_688n);
    expect(algebraVenueBySourceId("POLYGON", venue.deployment.factory)?.protocol.id).toBe("quickswap-v3");
    expect(algebraVenueBySourceId("ARBITRUM", venue.deployment.factory)).toBeNull();
  });

  it("derives live Polygon QuickSwap V3 pool addresses regardless of token order", () => {
    const { protocol, deployment } = resolveAlgebraVenue("quickswap-v3", "POLYGON");
    expect(protocol.poolAddress(deployment, WPOL, USDC_E)).toBe("0xAE81FAc689A1b4b1e06e7ef4a2ab4CD8aC0A087D");
    expect(protocol.poolAddress(deployment, USDC_E, WPOL)).toBe("0xAE81FAc689A1b4b1e06e7ef4a2ab4CD8aC0A087D");
    expect(protocol.poolAddress(deployment, WPOL, USDC)).toBe("0x6669B4706cC152F359e947BCa68E263A87c52634");
    expect(protocol.poolAddress(deployment, WETH, USDC_E)).toBe("0x55CAaBB0d2b704FD0eF8192A7E35D8837e678207");
    expect(protocol.poolAddress(deployment, WETH, USDC)).toBe("0xa6AeDF7c4Ed6e821E67a6BfD56FD1702aD9a9719");
    expect(protocol.poolAddress(deployment, USDC_E, USDT)).toBe("0x7B925e617aefd7FB3a93Abe3a701135D7a1Ba710");
    expect(protocol.poolAddress(deployment, USDC, USDT)).toBe("0x0e3Eb2C75Bd7dD0e12249d96b1321d9570764D77");
    expect(protocol.poolAddress(deployment, WETH, WPOL)).toBe("0x479e1B71A702a595e19b6d5932CD5c863ab57ee0");
    expect(protocol.poolAddress(deployment, WBTC, WETH)).toBe("0xAC4494e30a85369e332BDB5230d6d694d4259DbC");
  });
});
