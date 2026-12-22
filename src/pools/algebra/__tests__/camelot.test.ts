import { describe, expect, it } from "bun:test";
import { encodeEventTopics, encodeAbiParameters, toEventSelector, type Address } from "viem";
import {
  ALGEBRA_FACTORY_POOL_EVENT,
  ALGEBRA_INTEGRAL_BURN_EVENT,
  ALGEBRA_INTEGRAL_FEE_EVENT,
  ALGEBRA_INTEGRAL_PLUGIN_CONFIG_EVENT,
  ALGEBRA_INTEGRAL_PLUGIN_EVENT,
  ALGEBRA_INTEGRAL_SWAP_EVENT,
  ALGEBRA_MINT_EVENT,
  ALGEBRA_TICK_SPACING_EVENT,
  ALGEBRA_V19_BURN_EVENT,
  ALGEBRA_V19_FEE_EVENT,
  ALGEBRA_V19_SWAP_EVENT,
  decodeAlgebraIntegralBurn,
  decodeAlgebraIntegralFee,
  decodeAlgebraIntegralPlugin,
  decodeAlgebraIntegralPluginConfig,
  decodeAlgebraIntegralSwap,
  decodeAlgebraMint,
  decodeAlgebraPoolCreated,
  decodeAlgebraTickSpacing,
  decodeAlgebraV19Burn,
  decodeAlgebraV19Fee,
  decodeAlgebraV19Swap,
} from "../core/events";
import { hasPluginBeforeSwap, hasPluginDynamicFee, isSupportedIntegralPluginConfig } from "../core/plugin";
import { algebraVenueBySourceId, allAlgebraVenues, resolveAlgebraVenue } from "../protocols/registry";

const WETH: Address = "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1";
const USDC: Address = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const USDT: Address = "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9";
const ARB: Address = "0x912CE59144191C1204E64559FE8253a0e49E6548";

describe("Algebra protocol registry and Camelot V3 / V4", () => {
  it("resolves Camelot V3 (Algebra 1.9) and Camelot V4 (Algebra Integral) on Arbitrum", () => {
    expect(allAlgebraVenues().map((v) => `${v.deployment.chain}:${v.protocol.id}`)).toEqual([
      "ARBITRUM:camelot-v3",
      "ARBITRUM:camelot-v4",
      "POLYGON:quickswap-v3",
    ]);
    const v3 = resolveAlgebraVenue("camelot-v3", "ARBITRUM");
    const v4 = resolveAlgebraVenue("camelot-v4", "ARBITRUM");
    expect(v3.protocol.variant).toBe("v1.9");
    expect(v3.protocol.tickStepMode).toBe("raw-bitmap");
    expect(v4.protocol.variant).toBe("integral");
    expect(v4.protocol.tickStepMode).toBe("linked-list");
    expect(algebraVenueBySourceId("ARBITRUM", v3.deployment.factory)?.protocol.id).toBe("camelot-v3");
    expect(algebraVenueBySourceId("ARBITRUM", v4.deployment.factory)?.protocol.id).toBe("camelot-v4");
    expect(algebraVenueBySourceId("ETH", v3.deployment.factory)).toBeNull();
  });

  it("derives live Arbitrum Camelot V3 & V4 pool addresses regardless of token order", () => {
    const v3 = resolveAlgebraVenue("camelot-v3", "ARBITRUM");
    expect(v3.protocol.poolAddress(v3.deployment, WETH, USDC)).toBe("0xB1026b8e7276e7AC75410F1fcbbe21796e8f7526");
    expect(v3.protocol.poolAddress(v3.deployment, USDC, WETH)).toBe("0xB1026b8e7276e7AC75410F1fcbbe21796e8f7526");
    expect(v3.protocol.poolAddress(v3.deployment, WETH, USDT)).toBe("0x7CcCBA38E2D959fe135e79AEBB57CCb27B128358");
    expect(v3.protocol.poolAddress(v3.deployment, WETH, ARB)).toBe("0xe51635ae8136aBAc44906A8f230C2D235E9c195F");

    const v4 = resolveAlgebraVenue("camelot-v4", "ARBITRUM");
    expect(v4.protocol.poolAddress(v4.deployment, WETH, USDC)).toBe("0x20CdEA535dcF2B93BcE5e4dB8786Ac5163E28d81");
    expect(v4.protocol.poolAddress(v4.deployment, USDC, WETH)).toBe("0x20CdEA535dcF2B93BcE5e4dB8786Ac5163E28d81");
    expect(v4.protocol.poolAddress(v4.deployment, WETH, ARB)).toBe("0xeE9C3Bc28c325fB82e78fa68E3C6e521240433E5");
    expect(v4.protocol.poolAddress(v4.deployment, USDC, USDT)).toBe("0x429bD73Fe6e0342C2181ae107122487A59d44c25");
  });

  it("matches exact on-chain topic0 selectors for Algebra 1.9 and Integral events", () => {
    expect(toEventSelector(ALGEBRA_FACTORY_POOL_EVENT)).toBe("0x91ccaa7a278130b65168c3a0c8d3bcae84cf5e43704342bd3ec0b59e59c036db");
    expect(toEventSelector(ALGEBRA_V19_SWAP_EVENT)).toBe("0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67");
    expect(toEventSelector(ALGEBRA_MINT_EVENT)).toBe("0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde");
    expect(toEventSelector(ALGEBRA_V19_BURN_EVENT)).toBe("0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c");
    expect(toEventSelector(ALGEBRA_V19_FEE_EVENT)).toBe("0x8a89de70856bccec096661388f305b9a75f5f65cb0d8a0e1e803c39dabedb57f");
    expect(toEventSelector(ALGEBRA_TICK_SPACING_EVENT)).toBe("0x01413b1d5d4c359e9a0daa7909ecda165f6e8c51fe2ff529d74b22a5a7c02645");
    expect(toEventSelector(ALGEBRA_INTEGRAL_SWAP_EVENT)).toBe("0x121cb44ee54098b1a04743c487e7460d8dd429b27f88b1f4d4767396e1a59f79");
    expect(toEventSelector(ALGEBRA_INTEGRAL_BURN_EVENT)).toBe("0x932214d4a69c27c086643126ed97c32681da179064c678836c173f99bd13ca01");
    expect(toEventSelector(ALGEBRA_INTEGRAL_FEE_EVENT)).toBe("0x598b9f043c813aa6be3426ca60d1c65d17256312890be5118dab55b0775ebe2a");
    expect(toEventSelector(ALGEBRA_INTEGRAL_PLUGIN_EVENT)).toBe("0x27a3944eff2135a57675f17e72501038982b73620d01f794c72e93d61a3932a2");
    expect(toEventSelector(ALGEBRA_INTEGRAL_PLUGIN_CONFIG_EVENT)).toBe("0x3a6271b36c1b44bd6a0a0d56230602dc6919b7c17af57254306fadf5fee69dc3");
  });

  it("decodes Pool, Swap, Mint, Burn, Fee, TickSpacing, Plugin, and PluginConfig logs", () => {
    const poolAddr: Address = "0xB1026b8e7276e7AC75410F1fcbbe21796e8f7526";
    const createdTopics = encodeEventTopics({ abi: [ALGEBRA_FACTORY_POOL_EVENT], args: { token0: WETH, token1: USDC } });
    const createdData = encodeAbiParameters([{ type: "address" }], [poolAddr]);
    expect(decodeAlgebraPoolCreated({ topics: createdTopics as readonly `0x${string}`[], data: createdData })).toEqual({
      token0: WETH.toLowerCase() as Address,
      token1: USDC.toLowerCase() as Address,
      pool: poolAddr.toLowerCase() as Address,
    });

    const v19SwapTopics = encodeEventTopics({ abi: [ALGEBRA_V19_SWAP_EVENT], args: { sender: WETH, recipient: USDC } });
    const v19SwapData = encodeAbiParameters(
      [{ type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }],
      [1000n, -500n, 123456n, 999999n, -203365],
    );
    expect(decodeAlgebraV19Swap({ topics: v19SwapTopics as readonly `0x${string}`[], data: v19SwapData })).toEqual({
      kind: "swap", sqrtPriceX96: 123456n, liquidity: 999999n, tick: -203365,
    });

    const v19FeeTopics = encodeEventTopics({ abi: [ALGEBRA_V19_FEE_EVENT] });
    const v19FeeData = encodeAbiParameters([{ type: "uint16" }, { type: "uint16" }], [137, 250]);
    expect(decodeAlgebraV19Fee({ topics: v19FeeTopics as readonly `0x${string}`[], data: v19FeeData })).toEqual({
      kind: "fee", feeZto: 137, feeOtz: 250,
    });

    const mintTopics = encodeEventTopics({ abi: [ALGEBRA_MINT_EVENT], args: { owner: WETH, bottomTick: -100, topTick: 100 } });
    const mintData = encodeAbiParameters([{ type: "address" }, { type: "uint128" }, { type: "uint256" }, { type: "uint256" }], [WETH, 5000n, 1n, 2n]);
    expect(decodeAlgebraMint({ topics: mintTopics as readonly `0x${string}`[], data: mintData })).toEqual({
      kind: "liquidity", tickLower: -100, tickUpper: 100, liquidityDelta: 5000n,
    });

    const v19BurnTopics = encodeEventTopics({ abi: [ALGEBRA_V19_BURN_EVENT], args: { owner: WETH, bottomTick: -100, topTick: 100 } });
    const v19BurnData = encodeAbiParameters([{ type: "uint128" }, { type: "uint256" }, { type: "uint256" }], [2000n, 1n, 2n]);
    expect(decodeAlgebraV19Burn({ topics: v19BurnTopics as readonly `0x${string}`[], data: v19BurnData })).toEqual({
      kind: "liquidity", tickLower: -100, tickUpper: 100, liquidityDelta: -2000n,
    });

    const intSwapTopics = encodeEventTopics({ abi: [ALGEBRA_INTEGRAL_SWAP_EVENT], args: { sender: WETH, recipient: USDC } });
    const intSwapData = encodeAbiParameters(
      [{ type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }, { type: "uint24" }, { type: "uint24" }],
      [-1000n, 500n, 555555n, 888888n, -203384, 499, 0],
    );
    expect(decodeAlgebraIntegralSwap({ topics: intSwapTopics as readonly `0x${string}`[], data: intSwapData })).toEqual({
      kind: "swap", sqrtPriceX96: 555555n, liquidity: 888888n, tick: -203384, zeroForOne: false, overrideFee: 499, pluginFee: 0,
    });

    const intBurnTopics = encodeEventTopics({ abi: [ALGEBRA_INTEGRAL_BURN_EVENT], args: { owner: WETH, bottomTick: -60, topTick: 60 } });
    const intBurnData = encodeAbiParameters([{ type: "uint128" }, { type: "uint256" }, { type: "uint256" }, { type: "uint24" }], [777n, 1n, 2n, 0]);
    expect(decodeAlgebraIntegralBurn({ topics: intBurnTopics as readonly `0x${string}`[], data: intBurnData })).toEqual({
      kind: "liquidity", tickLower: -60, tickUpper: 60, liquidityDelta: -777n,
    });

    const intFeeTopics = encodeEventTopics({ abi: [ALGEBRA_INTEGRAL_FEE_EVENT] });
    const intFeeData = encodeAbiParameters([{ type: "uint16" }], [300]);
    expect(decodeAlgebraIntegralFee({ topics: intFeeTopics as readonly `0x${string}`[], data: intFeeData })).toEqual({
      kind: "fee", feeZto: 300, feeOtz: 300,
    });

    const tsTopics = encodeEventTopics({ abi: [ALGEBRA_TICK_SPACING_EVENT] });
    const tsData = encodeAbiParameters([{ type: "int24" }], [10]);
    expect(decodeAlgebraTickSpacing({ topics: tsTopics as readonly `0x${string}`[], data: tsData })).toEqual({
      kind: "tick-spacing", tickSpacing: 10,
    });

    const pluginTopics = encodeEventTopics({ abi: [ALGEBRA_INTEGRAL_PLUGIN_EVENT] });
    const pluginData = encodeAbiParameters([{ type: "address" }], [WETH]);
    expect(decodeAlgebraIntegralPlugin({ topics: pluginTopics as readonly `0x${string}`[], data: pluginData })).toEqual({
      kind: "plugin", plugin: WETH.toLowerCase() as Address,
    });

    const cfgTopics = encodeEventTopics({ abi: [ALGEBRA_INTEGRAL_PLUGIN_CONFIG_EVENT] });
    const cfgData = encodeAbiParameters([{ type: "uint8" }], [215]);
    expect(decodeAlgebraIntegralPluginConfig({ topics: cfgTopics as readonly `0x${string}`[], data: cfgData })).toEqual({
      kind: "plugin-config", pluginConfig: 215,
    });
  });

  it("classifies Integral pluginConfig bits and rejects out-of-range values", () => {
    expect(isSupportedIntegralPluginConfig(0)).toBe(true);
    expect(isSupportedIntegralPluginConfig(215)).toBe(true);
    expect(hasPluginBeforeSwap(215)).toBe(true);
    expect(hasPluginDynamicFee(215)).toBe(true);
    expect(hasPluginBeforeSwap(0)).toBe(false);
    expect(isSupportedIntegralPluginConfig(-1)).toBe(false);
    expect(isSupportedIntegralPluginConfig(256)).toBe(false);
  });
});
