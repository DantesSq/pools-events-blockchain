import { describe, expect, it } from "bun:test";
import type { Address } from "viem";
import { AERODROME_SLIPSTREAM_BASE_1, AERODROME_SLIPSTREAM_BASE_2 } from "@/pools/v3/protocols/aerodrome/chains/base";
import type { TokenPairPool } from "../../db/repositories/pools";
import { branch, chainHarness, hash, type MulticallQuery } from "../../state/__tests__/fixtures/chain";
import { V3PoolFees } from "../fees/pool-fees";

const WETH: Address = "0x4200000000000000000000000000000000000006";
const USDC: Address = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const FACTORY = AERODROME_SLIPSTREAM_BASE_1.factory.toLowerCase() as Address;
const MODULE = AERODROME_SLIPSTREAM_BASE_1.feeModule!.toLowerCase() as Address;
const MOVING: Address = "0xb2cc224c1c9fee385f8ad6a55b4d94e92359dc59";
const STEADY: Address = "0xdbc6998296caa1652a810dc8d3baf4a8294330f1";

// Base makes 300 blocks a minute
const MINUTE = 300n;
const at = (number: bigint) => ({ number, hash: hash(`at:${number}`) });

function row(poolId: Address): TokenPairPool {
  return { poolId, sourceAddress: FACTORY, protocol: "aerodrome", token0: WETH, token1: USDC, tickSpacing: 100, hooks: null, fee: null };
}

function manyPools(count: number): Address[] {
  return Array.from({ length: count }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}` as Address);
}

function setup(pools: readonly Address[] = [MOVING, STEADY]) {
  const t = chainHarness(branch(1));
  const fee = new Map<Address, number | "revert">(pools.map((pool) => [pool, 80]));
  const scaling = new Map<Address, bigint>();
  const world = { module: MODULE as Address | "revert", down: false };
  const asked: MulticallQuery[] = [];
  const warnings: string[] = [];
  t.onMulticall((query) => {
    if (world.down) throw new Error("endpoint down");
    asked.push(query);
    return query.contracts.map(({ address, functionName, args }) => {
      const to = address.toLowerCase() as Address;
      if (functionName === "swapFeeModule") return world.module === "revert" ? { status: "failure", error: new Error("reverted") } : { status: "success", result: world.module };
      if (functionName === "defaultScalingFactor") return { status: "success", result: 0n };
      if (functionName === "dynamicFeeConfig") return { status: "success", result: [80, 2000, scaling.get((args![0] as Address).toLowerCase() as Address) ?? 0n, false, 0] };
      const answer = fee.get(to);
      return typeof answer === "number" ? { status: "success", result: answer } : { status: "failure", error: new Error("reverted") };
    });
  });
  const fees = new V3PoolFees({
    pool: t.pool,
    config: { chain: "BASE", multicall3: t.config.multicall3, blockTimeMs: 200 },
    log: { warn: (message: string) => { warnings.push(message); } },
  });
  const rows = pools.map(row);
  const update = (block: bigint, tracked: readonly Address[] = pools) => fees.update(tracked, () => rows, at(block));
  /** `fee` and `dynamicFeeConfig` calls of one request, by pool */
  const calls = (query: MulticallQuery) => query.contracts
    .filter(({ functionName }) => functionName === "fee" || functionName === "dynamicFeeConfig")
    .map(({ address, functionName, args }) => `${functionName}:${functionName === "fee" ? address.toLowerCase() : (args![0] as string).toLowerCase()}`);
  return { t, fees, fee, scaling, world, asked, warnings, update, calls };
}

describe("Slipstream's moving fees", () => {
  it("reads every pool's fee and kind at first, then a moving pool every cycle and a steady one a minute later", async () => {
    const x = setup();
    x.scaling.set(MOVING, 7_750_000n);
    x.fee.set(MOVING, 131);

    await x.update(1_000n);
    expect(x.asked).toHaveLength(1);
    expect(x.asked[0]!.blockNumber).toBe(1_000n);
    expect(x.asked[0]!.contracts.slice(0, 2).map(({ address, functionName }) => [address.toLowerCase(), functionName])).toEqual([
      [FACTORY, "swapFeeModule"],
      [MODULE, "defaultScalingFactor"],
    ]);
    expect(x.calls(x.asked[0]!)).toEqual([`fee:${MOVING}`, `dynamicFeeConfig:${MOVING}`, `fee:${STEADY}`, `dynamicFeeConfig:${STEADY}`]);
    expect(x.fees.get(MOVING)).toEqual({ fee: 131 });
    expect(x.fees.get(STEADY)).toEqual({ fee: 80 });
    const steadyFee = x.fees.get(STEADY);
    const movingFee = x.fees.get(MOVING);

    x.fee.set(STEADY, 90);
    await x.update(1_010n);
    expect(x.calls(x.asked[1]!)).toEqual([`fee:${MOVING}`]);
    // the same fee keeps its object: the publisher tells a change by identity
    expect(x.fees.get(MOVING)).toBe(movingFee);
    expect(x.fees.get(STEADY)).toBe(steadyFee);

    x.fee.set(MOVING, 146);
    await x.update(1_020n);
    expect(x.fees.get(MOVING)).toEqual({ fee: 146 });
    expect(x.fees.get(STEADY)).toBe(steadyFee);

    await x.update(1_000n + MINUTE);
    expect(x.calls(x.asked[3]!)).toEqual([`fee:${MOVING}`, `dynamicFeeConfig:${MOVING}`, `fee:${STEADY}`, `dynamicFeeConfig:${STEADY}`]);
    expect(x.fees.get(STEADY)).toEqual({ fee: 90 });
    expect(x.asked).toHaveLength(4);
  });

  it("follows a pool that the fee manager turns from steady to moving, within the minute", async () => {
    const x = setup();
    await x.update(1_000n);
    await x.update(1_010n);
    // nothing moves, and nothing is a minute old
    expect(x.asked).toHaveLength(1);

    x.scaling.set(STEADY, 1_000_000n);
    await x.update(1_000n + MINUTE);
    await x.update(1_010n + MINUTE);
    expect(x.calls(x.asked[2]!)).toEqual([`fee:${STEADY}`]);
  });

  it("has no fee for a pool whose read fails or is at the 50% cap, and takes the next good one", async () => {
    const x = setup();
    x.scaling.set(MOVING, 7_750_000n);
    await x.update(1_000n);
    x.fee.set(MOVING, "revert");
    await x.update(1_010n);
    expect(x.fees.get(MOVING)).toBeUndefined();
    x.fee.set(MOVING, 500_000);
    await x.update(1_020n);
    expect(x.fees.get(MOVING)).toBeUndefined();
    x.fee.set(MOVING, 120);
    await x.update(1_030n);
    expect(x.fees.get(MOVING)).toEqual({ fee: 120 });
    expect(x.fees.get(STEADY)).toEqual({ fee: 80 });
  });

  it("reads every pool as moving while the factory's fee module is not the verified one, and says so once", async () => {
    const x = setup();
    x.world.module = AERODROME_SLIPSTREAM_BASE_2.feeModule!;
    await x.update(1_000n);
    await x.update(1_010n);
    expect(x.calls(x.asked[1]!)).toEqual([`fee:${MOVING}`, `fee:${STEADY}`]);
    expect(x.warnings).toHaveLength(1);
    expect(x.warnings[0]).toContain(AERODROME_SLIPSTREAM_BASE_1.factory);

    x.world.module = MODULE;
    await x.update(1_000n + MINUTE);
    await x.update(1_010n + MINUTE);
    expect(x.asked).toHaveLength(3);
    expect(x.warnings).toHaveLength(1);

    // and it is said again when it happens again
    x.world.module = "revert";
    await x.update(1_000n + 2n * MINUTE);
    expect(x.warnings).toHaveLength(2);
  });

  it("sends no more than three requests a cycle and reads the rest in turn", async () => {
    const pools = manyPools(200);
    const x = setup(pools);
    await x.update(1_000n);
    expect(x.asked).toHaveLength(3);
    const first = x.asked.flatMap(x.calls).filter((call) => call.startsWith("fee:"));
    // a pool of unknown kind is planned at a moving pool's gas: 37 of them and the venue's calls stay under 6M
    expect(first).toHaveLength(111);
    expect(pools.filter((pool) => x.fees.get(pool)).length).toBe(111);

    await x.update(1_010n);
    expect(x.asked).toHaveLength(6);
    const second = x.asked.slice(3).flatMap(x.calls).filter((call) => call.startsWith("fee:"));
    expect(second).toHaveLength(89);
    expect(new Set([...first, ...second]).size).toBe(200);
    expect(pools.every((pool) => x.fees.get(pool)?.fee === 80)).toBe(true);

    await x.update(1_020n);
    expect(x.asked).toHaveLength(6);
  });

  it("spreads the steady pools that come due together over the cycles, in one request each", async () => {
    const pools = manyPools(200);
    const x = setup(pools);
    await x.update(1_000n);
    await x.update(1_000n);
    expect(x.asked).toHaveLength(6);

    // steady pools are planned at 50,000 gas each: 119 and the venue's calls stay under 6M
    await x.update(1_000n + MINUTE);
    expect(x.asked).toHaveLength(7);
    expect(x.calls(x.asked[6]!).filter((call) => call.startsWith("fee:"))).toHaveLength(119);
    await x.update(1_010n + MINUTE);
    expect(x.asked).toHaveLength(8);
    expect(x.calls(x.asked[7]!).filter((call) => call.startsWith("fee:"))).toHaveLength(81);
    await x.update(1_020n + MINUTE);
    expect(x.asked).toHaveLength(8);
  });

  it("keeps the fees it has when the endpoint fails, warns, and reads at the next cycle", async () => {
    const x = setup();
    x.scaling.set(MOVING, 7_750_000n);
    await x.update(1_000n);
    x.world.down = true;
    x.fee.set(MOVING, 200);
    await x.update(1_010n);
    expect(x.fees.get(MOVING)).toEqual({ fee: 80 });
    expect(x.warnings).toHaveLength(1);
    expect(x.warnings[0]).toContain("moving fees not read at 1010");
    x.world.down = false;
    await x.update(1_020n);
    expect(x.fees.get(MOVING)).toEqual({ fee: 200 });
  });

  it("forgets a pool that is no longer tracked", async () => {
    const x = setup();
    x.scaling.set(MOVING, 7_750_000n);
    await x.update(1_000n);
    await x.update(1_010n, [STEADY]);
    expect(x.fees.get(MOVING)).toBeUndefined();
    expect(x.asked).toHaveLength(1);
  });

  it("reads a pool again from the start when the cursor went back over a reorg", async () => {
    const x = setup();
    await x.update(1_000n);
    x.fee.set(STEADY, 95);
    await x.update(990n);
    expect(x.fees.get(STEADY)).toEqual({ fee: 95 });
  });
});
