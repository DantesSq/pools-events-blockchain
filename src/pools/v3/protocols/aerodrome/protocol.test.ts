import { describe, expect, it } from "bun:test";
import { toEventSelector, type Address, type Hex } from "viem";
import { v3StateEvents } from "@/tracker/v3/state/decode-log";
import { findDiscoveryDeployment } from "@/tracker/discovery/targets";
import { v3VenueBySourceId } from "../registry";
import { UNISWAP_V3_POOL_CREATED_EVENT } from "../uniswap/abi";
import { SLIPSTREAM_CREATED_1, SLIPSTREAM_CREATED_3 } from "./__fixtures__/pool-created";
import { SLIPSTREAM_POOL_CREATED_EVENT } from "./abi";
import { AERODROME_SLIPSTREAM_BASE_1, AERODROME_SLIPSTREAM_BASE_2, AERODROME_SLIPSTREAM_BASE_3, AERODROME_SLIPSTREAM_BASE_4 } from "./chains/base";
import { decodeSlipstreamPoolCreated } from "./events";
import { slipstreamDescribes, slipstreamFeeKind, slipstreamPoolCalls, slipstreamVenueCalls } from "./fees";
import { slipstreamHookDescribes, slipstreamHookFeeKind, slipstreamHookPoolCalls, slipstreamHookVenueCalls } from "./hook-fees";
import { SLIPSTREAM_MOVING_FEES } from "./moving-fees";
import { AERODROME_SLIPSTREAM } from "./protocol";

const WETH: Address = "0x4200000000000000000000000000000000000006";
const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

// `factory.getPool(WETH, USDC, spacing)` on Base at block 75,997,980
const POOLS: [typeof AERODROME_SLIPSTREAM_BASE_1, number, Address][] = [
  [AERODROME_SLIPSTREAM_BASE_1, 1, "0xdbc6998296caA1652A810dc8D3BaF4A8294330f1"],
  [AERODROME_SLIPSTREAM_BASE_1, 100, "0xb2cc224c1c9feE385f8ad6a55b4d94E92359DC59"],
  [AERODROME_SLIPSTREAM_BASE_1, 2000, "0x0652202C4b2D09CB93aEDeFAdc14B36869483a98"],
  [AERODROME_SLIPSTREAM_BASE_2, 50, "0xc758d81B9b81A6FCDAd075bD471874A2c46B54e0"],
  [AERODROME_SLIPSTREAM_BASE_2, 500, "0x56AeaF4af2DF4bdFD9D865830Fefdd278b25E7Ef"],
  [AERODROME_SLIPSTREAM_BASE_3, 1, "0x4e392fBfE4D0557C82D2F97F02ec39daA31516dd"],
  [AERODROME_SLIPSTREAM_BASE_3, 10, "0x493E74Eda2720e127BAcCC1A19B2D567Bc14aB43"],
  [AERODROME_SLIPSTREAM_BASE_3, 50, "0x3FE04A59Ebd38cF06080a6F60a98D124eb59392A"],
];

const CREATED_TOPIC: Hex = "0xab0d57f0df537bb25e80245ef7748fa62353808c54d6e528a9dd20887aed9ac2";
const CREATED_1: { topics: Hex[]; data: Hex } = SLIPSTREAM_CREATED_1;
const CREATED_3: { topics: Hex[]; data: Hex } = SLIPSTREAM_CREATED_3;

describe("Aerodrome Slipstream", () => {
  it("derives the pools of all three Base factories from each one's implementation", () => {
    for (const [deployment, spacing, pool] of POOLS) {
      expect(AERODROME_SLIPSTREAM.poolAddress(deployment, USDC, WETH, spacing)).toBe(pool);
    }
    const [first, second, third] = [AERODROME_SLIPSTREAM_BASE_1, AERODROME_SLIPSTREAM_BASE_2, AERODROME_SLIPSTREAM_BASE_3]
      .map((deployment) => AERODROME_SLIPSTREAM.poolAddress(deployment, WETH, USDC, 50));
    expect(new Set([first, second, third]).size).toBe(3);
  });

  it("reads its own PoolCreated, keyed by tick spacing, and the pool the log names is the derived one", () => {
    expect(toEventSelector(SLIPSTREAM_POOL_CREATED_EVENT)).toBe(CREATED_TOPIC);
    expect(toEventSelector(UNISWAP_V3_POOL_CREATED_EVENT)).not.toBe(CREATED_TOPIC);

    const one = decodeSlipstreamPoolCreated(CREATED_1);
    expect(one).toEqual({
      token0: "0x3b13447aba1f5f461ea6efc72223d02b18f12982", token1: WETH.toLowerCase() as Address,
      pool: "0x0f2936d613dd3701d8e923a68d60b20a1fbdbd14", poolKey: 200, tickSpacing: 200,
    });
    expect(AERODROME_SLIPSTREAM.poolAddress(AERODROME_SLIPSTREAM_BASE_1, one.token0, one.token1, one.poolKey).toLowerCase()).toBe(one.pool);

    // a spacing that was not enabled in August 2026
    const three = decodeSlipstreamPoolCreated(CREATED_3);
    expect(three.tickSpacing).toBe(150);
    expect(AERODROME_SLIPSTREAM.poolAddress(AERODROME_SLIPSTREAM_BASE_3, three.token0, three.token1, three.poolKey).toLowerCase()).toBe(three.pool);
    expect(AERODROME_SLIPSTREAM.poolAddress(AERODROME_SLIPSTREAM_BASE_1, three.token0, three.token1, three.poolKey).toLowerCase()).not.toBe(three.pool);
  });

  it("refuses a log that is not its PoolCreated", () => {
    expect(() => decodeSlipstreamPoolCreated({ ...CREATED_1, topics: [toEventSelector(UNISWAP_V3_POOL_CREATED_EVENT), ...CREATED_1.topics.slice(1)] })).toThrow();
    expect(() => decodeSlipstreamPoolCreated({ ...CREATED_1, topics: CREATED_1.topics.slice(0, 3) })).toThrow();
    // tokens out of order
    expect(() => decodeSlipstreamPoolCreated({ ...CREATED_1, topics: [CREATED_TOPIC, CREATED_1.topics[2]!, CREATED_1.topics[1]!, CREATED_1.topics[3]!] })).toThrow("Invalid PoolCreated fields");
  });

  it("takes any tick spacing as a pool key and nothing that is not one", () => {
    for (const spacing of [1, 10, 50, 80, 100, 150, 200, 500, 2000, 16_383]) expect(AERODROME_SLIPSTREAM.tickSpacingFor(spacing)).toBe(spacing);
    for (const wrong of [0, -1, 1.5, 16_384]) expect(() => AERODROME_SLIPSTREAM.tickSpacingFor(wrong)).toThrow("no tick spacing");
  });

  it("has no protocol fee in slot0 and says so instead of decoding `unlocked`", () => {
    expect(AERODROME_SLIPSTREAM.protocolFeeInSlot0).toBe(false);
    expect(() => AERODROME_SLIPSTREAM.decodeProtocolFees([0n, 0, 0, 0, 0, true])).toThrow("no protocol fee in slot0");
  });

  it("shares Uniswap's pool events, so Base's v3 stream asks for no new topic", () => {
    const { events } = v3StateEvents("BASE");
    // Uniswap's Swap, Mint and Burn, and PancakeSwap's Swap
    expect(events).toHaveLength(4);
  });

  it("derives the fourth factory's pools, clones of another implementation under the same salt", () => {
    // `getPool(WETH, USDC, spacing)` on Base at block 76,012,097
    const pools: [number, Address][] = [
      [1, "0x20023Ded8b82E1E7157734C730121A831EF08447"],
      [50, "0x4A7af46bC8aBc00048c6c7920a1488DAF568366c"],
      [100, "0x2A430bEbD2082d8e05D56d64DEDE8944279bbC24"],
    ];
    for (const [spacing, pool] of pools) {
      expect(AERODROME_SLIPSTREAM.poolAddress(AERODROME_SLIPSTREAM_BASE_4, USDC, WETH, spacing)).toBe(pool);
    }
    expect(AERODROME_SLIPSTREAM.tickSpacingFor(250)).toBe(250);
  });

  it("is four deployments on Base, each found by its factory", () => {
    expect(() => findDiscoveryDeployment("BASE", "v3", "aerodrome")).toThrow("4 v3 aerodrome deployments on BASE");
    for (const deployment of [AERODROME_SLIPSTREAM_BASE_1, AERODROME_SLIPSTREAM_BASE_2, AERODROME_SLIPSTREAM_BASE_3, AERODROME_SLIPSTREAM_BASE_4]) {
      const found = findDiscoveryDeployment("BASE", "v3", "aerodrome", deployment.factory);
      expect(found.deployBlock).toBe(deployment.deployBlock);
      expect(toEventSelector(found.creationEvent.event)).toBe(CREATED_TOPIC);
      expect(v3VenueBySourceId("BASE", deployment.factory)?.deployment).toBe(deployment);
    }
  });
});

describe("which Slipstream fees move", () => {
  const deployment = AERODROME_SLIPSTREAM_BASE_1;
  const module = deployment.feeModule!;
  const venue = [module, 0n];
  // `dynamicFeeConfig` of WETH/USDC spacing 100 and spacing 1 on the first factory, block 75,999,074
  const moving = [100, 2000, 7_750_000n, false, 0];
  const steady = [80, 0, 0n, false, 0];

  it("asks the factory for its module, the module for its default, and the module for each pool", () => {
    expect(slipstreamVenueCalls(deployment).map(({ address, functionName }) => [address, functionName])).toEqual([
      [deployment.factory, "swapFeeModule"],
      [module, "defaultScalingFactor"],
    ]);
    expect(slipstreamPoolCalls(deployment, WETH).map(({ address, functionName, args }) => [address, functionName, args])).toEqual([
      [module, "dynamicFeeConfig", [WETH]],
    ]);
  });

  it("calls a pool moving for its own scaling factor, the module's default, or an initial fee", () => {
    expect(slipstreamFeeKind(deployment, venue, [moving])).toBe("moving");
    expect(slipstreamFeeKind(deployment, venue, [steady])).toBe("steady");
    expect(slipstreamFeeKind(deployment, [deployment.feeModule, 1n], [steady])).toBe("moving");
    expect(slipstreamFeeKind(deployment, venue, [[80, 0, 0n, true, 50]])).toBe("moving");
  });

  it("calls a pool moving when it cannot tell, and never withheld: `fee()` is what a swap pays whatever the module", () => {
    expect(slipstreamFeeKind(deployment, venue, [undefined])).toBe("moving");
    expect(slipstreamFeeKind(deployment, venue, [[80, 0, 0n]])).toBe("moving");
    expect(slipstreamFeeKind(deployment, [undefined, 0n], [steady])).toBe("moving");
    expect(slipstreamFeeKind(deployment, [deployment.feeModule, undefined], [steady])).toBe("moving");
    expect(slipstreamFeeKind(deployment, [AERODROME_SLIPSTREAM_BASE_2.feeModule, 0n], [steady])).toBe("moving");
  });

  it("knows its fee module by address, whatever the case", () => {
    expect(slipstreamDescribes(deployment, [deployment.feeModule!.toLowerCase(), 0n])).toBe(true);
    expect(slipstreamDescribes(deployment, [AERODROME_SLIPSTREAM_BASE_2.feeModule, 0n])).toBe(false);
    expect(slipstreamDescribes(deployment, [])).toBe(false);
  });
});

describe("which of the fourth factory's pools have a fee to publish", () => {
  const deployment = AERODROME_SLIPSTREAM_BASE_4;
  const [free, taxed] = deployment.swapHooks!;
  // each hook's `mevTaxModule`, `defaultScalingFactor` and its module's `priorityFeeMultiplier`, block 76,012,097
  const venue = [free!.mevTaxModule, 0n, 0n, taxed!.mevTaxModule, 0n, 350_000n];
  // `dynamicFeeConfig` of WETH/USDC spacing 50 and of a pool nobody set, on the first hook
  const moving = [260, 3000, 41_600_000n, false, 0];
  const steady = [0, 0, 0n, false, 0];
  const POOL: Address = "0x4A7af46bC8aBc00048c6c7920a1488DAF568366c";

  it("asks each registered hook for its tax module and default, each module for its multiplier, and for a pool its hook and both hooks' settings", () => {
    expect(slipstreamHookVenueCalls(deployment).map(({ address, functionName }) => [address, functionName])).toEqual([
      [free!.hook, "mevTaxModule"], [free!.hook, "defaultScalingFactor"], [free!.mevTaxModule, "priorityFeeMultiplier"],
      [taxed!.hook, "mevTaxModule"], [taxed!.hook, "defaultScalingFactor"], [taxed!.mevTaxModule, "priorityFeeMultiplier"],
    ]);
    expect(slipstreamHookPoolCalls(deployment, POOL).map(({ address, functionName, args }) => [address, functionName, args])).toEqual([
      [deployment.factory, "getPoolSwapHook", [POOL]],
      [free!.hook, "dynamicFeeConfig", [POOL]],
      [taxed!.hook, "dynamicFeeConfig", [POOL]],
    ]);
  });

  it("gives a pool on the hook that taxes nothing its kind from that hook's setting", () => {
    expect(slipstreamHookFeeKind(deployment, venue, [free!.hook, moving, steady])).toBe("moving");
    expect(slipstreamHookFeeKind(deployment, venue, [free!.hook.toLowerCase(), steady, moving])).toBe("steady");
    expect(slipstreamHookFeeKind(deployment, [free!.mevTaxModule, 5n, 0n, ...venue.slice(3)], [free!.hook, steady, steady])).toBe("moving");
    expect(slipstreamHookFeeKind(deployment, venue, [free!.hook, undefined, steady])).toBe("moving");
  });

  it("withholds a pool on the taxed hook, on a hook nobody registered, and when its hook is not answered", () => {
    expect(slipstreamHookFeeKind(deployment, venue, [taxed!.hook, steady, moving])).toBe("withheld");
    expect(slipstreamHookFeeKind(deployment, venue, [WETH, moving, moving])).toBe("withheld");
    expect(slipstreamHookFeeKind(deployment, venue, [undefined, moving, moving])).toBe("withheld");
  });

  it("withholds every pool of a hook whose tax was switched on or whose module was replaced, and gives the taxed hook's back when its tax is off", () => {
    expect(slipstreamHookFeeKind(deployment, [free!.mevTaxModule, 0n, 1n, ...venue.slice(3)], [free!.hook, steady, steady])).toBe("withheld");
    expect(slipstreamHookFeeKind(deployment, [taxed!.mevTaxModule, 0n, 0n, ...venue.slice(3)], [free!.hook, steady, steady])).toBe("withheld");
    expect(slipstreamHookFeeKind(deployment, [free!.mevTaxModule, 0n, undefined, ...venue.slice(3)], [free!.hook, steady, steady])).toBe("withheld");
    expect(slipstreamHookFeeKind(deployment, [...venue.slice(0, 3), taxed!.mevTaxModule, 0n, 0n], [taxed!.hook, steady, moving])).toBe("moving");
  });

  it("is as described while each hook names its registered module, taxed or not", () => {
    expect(slipstreamHookDescribes(deployment, venue)).toBe(true);
    expect(slipstreamHookDescribes(deployment, [...venue.slice(0, 3), free!.mevTaxModule, 0n, 350_000n])).toBe(false);
    expect(slipstreamHookDescribes(deployment, venue.slice(0, 3))).toBe(false);
  });

  it("is told from the older factories by its hooks, and budgets a steady read like a moving one", () => {
    expect(SLIPSTREAM_MOVING_FEES.poolCalls(deployment, POOL)).toHaveLength(3);
    expect(SLIPSTREAM_MOVING_FEES.poolCalls(AERODROME_SLIPSTREAM_BASE_1, POOL)).toHaveLength(1);
    expect(SLIPSTREAM_MOVING_FEES.kind(deployment, venue, [taxed!.hook, steady, steady])).toBe("withheld");
    expect(SLIPSTREAM_MOVING_FEES.gas(deployment)).toEqual({ movingFee: 200_000, steadyFee: 200_000, poolCall: 10_000 });
    expect(SLIPSTREAM_MOVING_FEES.gas(AERODROME_SLIPSTREAM_BASE_1).steadyFee).toBe(40_000);
  });
});
