import { describe, expect, it } from "bun:test";
import { encodeAbiParameters, encodeEventTopics, getAddress, zeroAddress, type Address, type Hex } from "viem";
import { RAMSES_V2_PAIR_CREATED_EVENT } from "@/pools/v2/protocols/ramses/abi";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import { resolveV3Venue } from "@/pools/v3/protocols/registry";
import { DYNAMIC_FEE_FLAG } from "@/pools/v4/core/abi";
import { BEFORE_SWAP_FLAG, BEFORE_SWAP_RETURNS_DELTA_FLAG } from "@/pools/v4/core/hooks";
import { decodeCreationLog } from "../creation-logs";
import type { CreationLog } from "../creation-logs/shared";
import { discoveryDeployments, findDiscoveryDeployment } from "../targets";
import { address, aerodromeV2, hash, initializeLog, pairLog, pancakeV3, poolCreatedLog, recordedV4, solidlyPoolLog, sushiV3, v2, v3, v4 } from "./creation-fixtures";

describe("creation decoder envelope", () => {
  const invalid: [string, Partial<CreationLog>][] = [
    ["wrong emitter", { address: address(123) }], ["wrong event", { topics: [hash("wrong event")] }],
    ["removed", { removed: true }], ["pending", { blockNumber: null as never }],
    ["missing block hash", { blockHash: null as never }], ["missing transaction", { transactionHash: null as never }],
    ["predeployment", { blockNumber: v2.deployBlock - 1n }], ["negative log index", { logIndex: -1 }],
    ["fractional transaction index", { transactionIndex: 0.5 }], ["unsafe index", { logIndex: Number.MAX_SAFE_INTEGER + 1 }],
  ];
  for (const [name, overrides] of invalid) it(`rejects ${name}`, () => {
    expect(() => decodeCreationLog(v2, { ...pairLog(), ...overrides })).toThrow();
  });
});

describe("v2 creation decoder", () => {
  for (const deployment of discoveryDeployments("ETH").filter((d) => d.target.family === "v2")) {
    it(`checks ${deployment.target.protocol} CREATE2 and retains the count`, () => {
      const decoded = decodeCreationLog(deployment, pairLog({ deployment, pairCount: 17n }));
      expect(decoded.pairCount).toBe(17n);
      expect(decoded.record).toMatchObject({ ...deployment.target, source: "logs", createdBlock: deployment.deployBlock,
        token0: address(1), token1: address(2), fee: null, hooks: null, hookClass: null });
      expect(() => decodeCreationLog(deployment, pairLog({ deployment, pair: address(999) }))).toThrow("CREATE2");
    });
  }
  for (const [name, options] of [
    ["zero token", { token0: zeroAddress }], ["equal tokens", { token1: address(1) }],
    ["unsorted tokens", { token0: address(3) }], ["zero count", { pairCount: 0n }],
  ] as const) it(`rejects ${name}`, () => {
    expect(() => decodeCreationLog(v2, pairLog(options))).toThrow("Invalid PairCreated");
  });
  it("refuses an unregistered factory", () => {
    const unregistered = { ...v2, target: { ...v2.target, sourceAddress: address(999) } };
    expect(() => decodeCreationLog(unregistered, { ...pairLog(), address: address(999) })).toThrow("registered UniV2 factory");
  });
});

describe("Solidly creation decoder", () => {
  for (const stable of [false, true]) it(`checks CREATE2 with stable ${stable} and retains the count`, () => {
    const decoded = decodeCreationLog(aerodromeV2, solidlyPoolLog({ stable, poolCount: 17n }));
    const venue = resolveV2Venue("aerodrome", "BASE");
    expect(decoded.pairCount).toBe(17n);
    expect(decoded.record).toMatchObject({ ...aerodromeV2.target, source: "logs", createdBlock: aerodromeV2.deployBlock,
      poolId: venue.protocol.pairAddress(venue.deployment, address(1), address(2), stable).toLowerCase() as Address,
      token0: address(1), token1: address(2), fee: null, hooks: null, hookClass: null });
  });
  it("refuses the other curve's address: the two pools of a pair differ", () => {
    const venue = resolveV2Venue("aerodrome", "BASE");
    const stablePool = venue.protocol.pairAddress(venue.deployment, address(1), address(2), true);
    expect(() => decodeCreationLog(aerodromeV2, solidlyPoolLog({ stable: false, pool: stablePool }))).toThrow("CREATE2");
  });
  for (const [name, options] of [
    ["zero token", { token0: zeroAddress }], ["equal tokens", { token1: address(1) }],
    ["unsorted tokens", { token0: address(3) }], ["zero count", { poolCount: 0n }],
  ] as const) it(`rejects ${name}`, () => {
    expect(() => decodeCreationLog(aerodromeV2, solidlyPoolLog(options))).toThrow("Invalid PoolCreated");
  });
  it("refuses Uniswap's PairCreated from the factory, and its own event from Uniswap's", () => {
    expect(() => decodeCreationLog(aerodromeV2, { ...pairLog(), address: aerodromeV2.target.sourceAddress, blockNumber: aerodromeV2.deployBlock })).toThrow();
    expect(() => decodeCreationLog(v2, { ...solidlyPoolLog(), address: v2.target.sourceAddress, blockNumber: v2.deployBlock })).toThrow();
  });
  it("refuses an unregistered factory", () => {
    const unregistered = { ...aerodromeV2, target: { ...aerodromeV2.target, sourceAddress: address(999) } };
    expect(() => decodeCreationLog(unregistered, { ...solidlyPoolLog(), address: address(999) })).toThrow("registered Solidly factory");
  });
});

describe("Arbitrum Camelot V2 & Ramses V2 creation decoders", () => {
  it("decodes Camelot V2 PairCreated and checks CREATE2", () => {
    const camelot = findDiscoveryDeployment("ARBITRUM", "v2", "camelot");
    const decoded = decodeCreationLog(camelot, pairLog({ deployment: camelot, pairCount: 4_462n }));
    expect(decoded.pairCount).toBe(4_462n);
    expect(decoded.record).toMatchObject({ ...camelot.target, token0: address(1), token1: address(2), source: "logs" });
    expect(() => decodeCreationLog(camelot, pairLog({ deployment: camelot, pair: address(999) }))).toThrow("CREATE2");
  });

  it("decodes Ramses V2 PairCreated (non-indexed stable) for both current and historical pairCodeHashes", () => {
    const ramses = findDiscoveryDeployment("ARBITRUM", "v2", "ramses");
    const weth: Address = "0x82af49447d8a07e3bd95bd0d56f35241523fbab1";
    const usdc: Address = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
    const usdce: Address = "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8";
    const makeLog = (token0: Address, token1: Address, stable: boolean, pair: Address, pairCount: bigint): CreationLog => ({
      address: ramses.target.sourceAddress,
      topics: encodeEventTopics({
        abi: [RAMSES_V2_PAIR_CREATED_EVENT],
        eventName: "PairCreated",
        args: { token0: getAddress(token0), token1: getAddress(token1) },
      }) as [Hex, ...Hex[]],
      data: encodeAbiParameters([{ type: "bool" }, { type: "address" }, { type: "uint256" }], [stable, getAddress(pair), pairCount]),
      blockNumber: ramses.deployBlock,
      blockHash: hash("ramses-block"),
      transactionHash: hash("ramses-tx"),
      transactionIndex: 0,
      logIndex: 0,
      removed: false,
    });
    // Historical WETH/USDC volatile pair (0x46eb... hash)
    const hist = decodeCreationLog(ramses, makeLog(weth, usdc, false, "0xea8cb16d47310d0f8c04a81ba1c6b000696ddbf9", 10n));
    expect(hist.pairCount).toBe(10n);
    expect(hist.record.poolId).toBe("0xea8cb16d47310d0f8c04a81ba1c6b000696ddbf9");
    // Current USDC/USDC.e volatile pair (0xa77e... hash)
    const curr = decodeCreationLog(ramses, makeLog(usdc, usdce, false, "0x527e4d3809b984c9a0903364a8c3905078ce1193", 313n));
    expect(curr.pairCount).toBe(313n);
    expect(curr.record.poolId).toBe("0x527e4d3809b984c9a0903364a8c3905078ce1193");
    // Wrong stable flag fails CREATE2
    expect(() => decodeCreationLog(ramses, makeLog(weth, usdc, true, "0xea8cb16d47310d0f8c04a81ba1c6b000696ddbf9", 10n))).toThrow("CREATE2");
  });

  it("decodes Ramses V2 CL (fee-keyed) and Ramses V3 CL (tickSpacing-keyed, fee=null) PoolCreated logs", () => {
    const ramsesV2CL = findDiscoveryDeployment("ARBITRUM", "v3", "ramses-v2");
    const v2Decoded = decodeCreationLog(ramsesV2CL, poolCreatedLog({ deployment: ramsesV2CL, fee: 250, tickSpacing: 5 }));
    expect(v2Decoded.record).toMatchObject({ ...ramsesV2CL.target, fee: 250, tickSpacing: 5, source: "logs" });

    const ramsesV3CL = findDiscoveryDeployment("ARBITRUM", "v3", "ramses");
    const usdc: Address = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
    const usdce: Address = "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8";
    const v3Decoded = decodeCreationLog(
      ramsesV3CL,
      poolCreatedLog({
        deployment: ramsesV3CL,
        token0: usdc,
        token1: usdce,
        fee: 100,
        tickSpacing: 1,
        pool: "0xA53D33E543A3831C49e10CF5f97F12bc754F77C8",
      }),
    );
    expect(v3Decoded.record).toMatchObject({
      ...ramsesV3CL.target,
      poolId: "0xa53d33e543a3831c49e10cf5f97f12bc754f77c8",
      fee: null,
      tickSpacing: 1,
      source: "logs",
    });
  });
});

describe("v3 creation decoder", () => {
  for (const [fee, tickSpacing] of [[100, 1], [500, 10], [3000, 60], [10000, 200]] as const) {
    it(`decodes the ${fee} tier with spacing ${tickSpacing} and checks CREATE2`, () => {
      const { protocol, deployment } = resolveV3Venue("uniswap", "ETH");
      const poolId = protocol.poolAddress(deployment, address(1), address(2), fee).toLowerCase() as Address;
      expect(decodeCreationLog(v3, poolCreatedLog({ fee, tickSpacing })).record).toEqual({ ...v3.target, poolId,
        token0: address(1), token1: address(2), fee, tickSpacing, hooks: null, hookFlags: null, isDynamicFee: null,
        hookClass: null, createdBlock: v3.deployBlock, source: "logs" });
    });
  }
  it("derives the address of a real pool: USDC/WETH 0.05%", () => {
    const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    const weth = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
    expect(decodeCreationLog(v3, poolCreatedLog({ token0: usdc, token1: weth, fee: 500, tickSpacing: 10 })).record.poolId)
      .toBe("0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640");
  });
  it("rejects a pool address the factory would not derive", () => {
    expect(() => decodeCreationLog(v3, poolCreatedLog({ pool: address(999) }))).toThrow("CREATE2");
  });
  it("rejects a tick spacing that is not the tier's", () => {
    expect(() => decodeCreationLog(v3, poolCreatedLog({ fee: 500, tickSpacing: 60 }))).toThrow("tick spacing differs");
  });
  it("rejects a fee tier the factory does not enable", () => {
    expect(() => decodeCreationLog(v3, poolCreatedLog({ fee: 2500, tickSpacing: 50, pool: address(999) }))).toThrow("no 2500 tier");
  });
  for (const [name, options] of [
    ["zero token", { token0: zeroAddress, pool: address(999) }], ["equal tokens", { token1: address(1), pool: address(999) }],
    ["unsorted tokens", { token0: address(2), token1: address(1), pool: address(999) }], ["zero pool", { pool: zeroAddress }],
    ["zero tick spacing", { tickSpacing: 0 }],
  ] as const) it(`rejects ${name}`, () => {
    expect(() => decodeCreationLog(v3, poolCreatedLog(options))).toThrow("Invalid PoolCreated");
  });
  it("refuses a factory that is not registered", () => {
    const unregistered = { ...v3, target: { ...v3.target, sourceAddress: address(999) } };
    expect(() => decodeCreationLog(unregistered, { ...poolCreatedLog(), address: address(999) })).toThrow("registered v3 factory");
  });
  it("rejects truncated ABI data", () => {
    expect(() => decodeCreationLog(v3, { ...poolCreatedLog(), data: "0x" })).toThrow();
  });
});

describe("v3 creation decoder, with Uniswap, SushiSwap and PancakeSwap all on ETH", () => {
  const forks = [v3, sushiV3, pancakeV3];

  it("decodes each factory's PoolCreated, one topic for all three, under its own protocol and at its own address", () => {
    const records = forks.map((deployment) => decodeCreationLog(deployment, poolCreatedLog({ deployment })).record);
    expect(records.map(({ protocol, sourceAddress }) => [protocol, sourceAddress]))
      .toEqual(forks.map(({ target }) => [target.protocol, target.sourceAddress]));
    expect(records.map(({ protocol }) => protocol)).toEqual(["uniswap", "sushiswap", "pancakeswap"]);
    expect(new Set(records.map(({ poolId }) => poolId)).size).toBe(3);
  });

  it("rejects a pool that another fork's factory would have made", () => {
    const uniswapPool = decodeCreationLog(v3, poolCreatedLog()).record.poolId;
    expect(() => decodeCreationLog(sushiV3, poolCreatedLog({ deployment: sushiV3, pool: uniswapPool }))).toThrow("CREATE2");
    expect(() => decodeCreationLog(pancakeV3, poolCreatedLog({ deployment: pancakeV3, pool: uniswapPool }))).toThrow("CREATE2");
    // Pancake's pools come from its PoolDeployer: an address derived from its factory is refused
    const { protocol, deployment } = resolveV3Venue("pancakeswap", "ETH");
    const { deployer: _, ...fromFactory } = deployment;
    const fromFactoryPool = protocol.poolAddress(fromFactory, address(1), address(2), 500);
    expect(() => decodeCreationLog(pancakeV3, poolCreatedLog({ deployment: pancakeV3, pool: fromFactoryPool }))).toThrow("CREATE2");
  });

  it("holds each fork to its own tiers: 2500 is Pancake's alone, 3000 is not Pancake's", () => {
    expect(decodeCreationLog(pancakeV3, poolCreatedLog({ deployment: pancakeV3, fee: 2500, tickSpacing: 50 })).record)
      .toMatchObject({ protocol: "pancakeswap", fee: 2500, tickSpacing: 50 });
    expect(decodeCreationLog(sushiV3, poolCreatedLog({ deployment: sushiV3, fee: 3000, tickSpacing: 60 })).record)
      .toMatchObject({ protocol: "sushiswap", fee: 3000, tickSpacing: 60 });
    expect(() => decodeCreationLog(sushiV3, poolCreatedLog({ deployment: sushiV3, fee: 2500, tickSpacing: 50, pool: address(999) })))
      .toThrow("no 2500 tier");
    expect(() => decodeCreationLog(pancakeV3, poolCreatedLog({ deployment: pancakeV3, fee: 3000, tickSpacing: 60, pool: address(999) })))
      .toThrow("no 3000 tier");
  });
});

describe("v4 creation decoder", () => {
  for (const { kind, log } of recordedV4) it(`verifies the recorded ${kind} Initialize id`, () => {
    const { record } = decodeCreationLog(v4, log);
    expect(record.poolId).toBe(log.topics[1]!);
    expect(record.createdBlock).toBe(log.blockNumber);
    expect(record.source).toBe("logs");
    if (kind === "native") expect(record.token0).toBe(zeroAddress);
    if (kind === "dynamic") expect(record.isDynamicFee).toBe(true);
  });
  const original = initializeLog();
  for (const [name, change] of [
    ["currency0", { currency0: address(1) }], ["currency1", { currency1: address(3) }],
    ["fee", { fee: 3000 }], ["tick spacing", { tickSpacing: 60 }], ["hooks", { hooks: address(0x1000) }],
  ] as const) it(`rejects ${name} changed under the original id`, () => {
    expect(() => decodeCreationLog(v4, initializeLog({ ...change, id: original.topics[1]! }))).toThrow("Derived PoolId");
  });
  it("rejects a tampered topics[1]", () => {
    const topics: CreationLog["topics"] = [...original.topics]; topics[1] = hash("wrong id");
    expect(() => decodeCreationLog(v4, { ...original, topics })).toThrow("Derived PoolId");
  });
  for (const options of [{ fee: DYNAMIC_FEE_FLAG + 1 }, { fee: 1_000_001 }, { tickSpacing: 0 },
    { tickSpacing: -1 }, { currency0: address(2) }, { currency0: address(3) }]) {
    it(`rejects invalid pool key ${JSON.stringify(options)}`, () => {
      expect(() => decodeCreationLog(v4, initializeLog(options))).toThrow("Invalid Initialize");
    });
  }
  for (const [flags, fee, expected] of [
    [0, 500, 0], [0x1000, 500, 0], [BEFORE_SWAP_FLAG, 500, 1],
    [BEFORE_SWAP_FLAG, DYNAMIC_FEE_FLAG, 2], [BEFORE_SWAP_FLAG | BEFORE_SWAP_RETURNS_DELTA_FLAG, DYNAMIC_FEE_FLAG, 3],
  ] as const) it(`keeps raw hook flags ${flags} and applies class ${expected}`, () => {
    expect(decodeCreationLog(v4, initializeLog({ hooks: address(flags), fee })).record)
      .toMatchObject({ hookFlags: flags, isDynamicFee: fee === DYNAMIC_FEE_FLAG, hookClass: expected });
  });
  it("rejects truncated ABI data", () => {
    expect(() => decodeCreationLog(v4, { ...original, data: "0x" })).toThrow();
  });
});
