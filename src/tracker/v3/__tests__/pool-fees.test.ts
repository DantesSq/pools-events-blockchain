import { describe, expect, it } from "bun:test";
import type { Address } from "viem";
import { resolveV3Venue } from "@/pools/v3/protocols/registry";
import type { TokenPairPool } from "../../db/repositories/pools";
import { branch, chainHarness, hash, type MulticallQuery } from "../../state/__tests__/fixtures/chain";
import { V3PoolFees } from "../fees/pool-fees";

const WETH: Address = "0x82af49447d8a07e3bd95bd0d56f35241523fbab1";
const USDC: Address = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
const USDC_E: Address = "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8";

const ramsesV2Factory = resolveV3Venue("ramses-v2", "ARBITRUM").deployment.factory.toLowerCase() as Address;
const ramsesV3Factory = resolveV3Venue("ramses", "ARBITRUM").deployment.factory.toLowerCase() as Address;
const uniFactory = resolveV3Venue("uniswap", "ARBITRUM").deployment.factory.toLowerCase() as Address;

const RAMSES_V2_POOL: Address = "0x6ce9bc2d8093d32adde4695a4530b96558388f7e";
const RAMSES_V3_POOL: Address = "0xa53d33e543a3831c49e10cf5f97f12bc754f77c8";
const UNI_V3_POOL: Address = "0xc6962004f452be9203591991d15f6b388e09e8d0";

const rows: TokenPairPool[] = [
  { poolId: RAMSES_V2_POOL, sourceAddress: ramsesV2Factory, protocol: "ramses-v2", token0: WETH, token1: USDC, tickSpacing: 10, hooks: null, fee: 500 },
  { poolId: RAMSES_V3_POOL, sourceAddress: ramsesV3Factory, protocol: "ramses", token0: USDC, token1: USDC_E, tickSpacing: 1, hooks: null, fee: null },
  { poolId: UNI_V3_POOL, sourceAddress: uniFactory, protocol: "uniswap", token0: WETH, token1: USDC, tickSpacing: 10, hooks: null, fee: 500 },
];

const at = (number: bigint) => ({ number, hash: hash(`at:${number}`) });

function setup(chain: "ARBITRUM" | "ETH" = "ARBITRUM") {
  const t = chainHarness(branch(1));
  const answers = new Map<Address, number | "revert">([[RAMSES_V2_POOL, 1500], [RAMSES_V3_POOL, 2]]);
  const asked: MulticallQuery[] = [];
  const warnings: string[] = [];
  let down = false;
  t.onMulticall((query) => {
    if (down) throw new Error("endpoint down");
    asked.push(query);
    return query.contracts.map(({ address }) => {
      const a = answers.get(address.toLowerCase() as Address);
      return typeof a === "number" ? { status: "success", result: a } : { status: "failure", error: new Error("reverted") };
    });
  });
  const fees = new V3PoolFees({
    pool: t.pool,
    config: { chain, multicall3: t.config.multicall3, blockTimeMs: chain === "ARBITRUM" ? 300 : 12_000 },
    log: { warn: (msg: string) => { warnings.push(msg); } },
  });
  return { t, fees, answers, asked, warnings, setDown: (v: boolean) => { down = v; } };
}

describe("v3 mutable pool fees", () => {
  it("polls Ramses V2 CL via currentFee() and Ramses V3 CL via fee(), skipping immutable Uniswap V3 pools", async () => {
    const x = setup();
    await x.fees.update([RAMSES_V2_POOL, RAMSES_V3_POOL, UNI_V3_POOL], () => rows, at(1_000n));
    expect(x.asked).toHaveLength(1);
    expect(x.asked[0]!.contracts.map(({ address, functionName }) => [address.toLowerCase(), functionName])).toEqual([
      [RAMSES_V2_POOL, "currentFee"],
      [RAMSES_V3_POOL, "fee"],
    ]);
    expect(x.fees.get(RAMSES_V2_POOL)).toEqual({ fee: 1500 });
    expect(x.fees.get(RAMSES_V3_POOL)).toEqual({ fee: 2 });
    expect(x.fees.get(UNI_V3_POOL)).toBeUndefined();
  });

  it("re-reads once a minute (200 Arbitrum blocks), preserves identity when unchanged, and updates when changed", async () => {
    const x = setup();
    await x.fees.update([RAMSES_V2_POOL, RAMSES_V3_POOL], () => rows, at(1_000n));
    const v2Obj = x.fees.get(RAMSES_V2_POOL);
    const v3Obj = x.fees.get(RAMSES_V3_POOL);
    x.answers.set(RAMSES_V2_POOL, 2500);
    await x.fees.update([RAMSES_V2_POOL, RAMSES_V3_POOL], () => rows, at(1_199n));
    expect(x.asked).toHaveLength(1);
    expect(x.fees.get(RAMSES_V2_POOL)).toBe(v2Obj);

    await x.fees.update([RAMSES_V2_POOL, RAMSES_V3_POOL], () => rows, at(1_200n));
    expect(x.asked).toHaveLength(2);
    expect(x.fees.get(RAMSES_V2_POOL)).toEqual({ fee: 2500 });
    expect(x.fees.get(RAMSES_V2_POOL)).not.toBe(v2Obj);
    expect(x.fees.get(RAMSES_V3_POOL)).toBe(v3Obj);
  });

  it("withdraws the fee on revert or when fee reaches D60's 50% cap, and retries on the next sweep", async () => {
    const x = setup();
    await x.fees.update([RAMSES_V2_POOL, RAMSES_V3_POOL], () => rows, at(1_000n));
    x.answers.set(RAMSES_V2_POOL, 500_000);
    x.answers.set(RAMSES_V3_POOL, "revert");
    await x.fees.update([RAMSES_V2_POOL, RAMSES_V3_POOL], () => rows, at(1_200n));
    expect(x.fees.get(RAMSES_V2_POOL)).toBeUndefined();
    expect(x.fees.get(RAMSES_V3_POOL)).toBeUndefined();

    // not retried mid-minute
    await x.fees.update([RAMSES_V2_POOL, RAMSES_V3_POOL], () => rows, at(1_210n));
    expect(x.asked).toHaveLength(2);

    x.answers.set(RAMSES_V2_POOL, 100);
    x.answers.set(RAMSES_V3_POOL, 5);
    await x.fees.update([RAMSES_V2_POOL, RAMSES_V3_POOL], () => rows, at(1_400n));
    expect(x.fees.get(RAMSES_V2_POOL)).toEqual({ fee: 100 });
    expect(x.fees.get(RAMSES_V3_POOL)).toEqual({ fee: 5 });
  });

  it("sends zero calls on chains with no mutable-fee v3 protocol (ETH)", async () => {
    const x = setup("ETH");
    await x.fees.update([UNI_V3_POOL], () => { throw new Error("should not read registry"); }, at(1_000n));
    expect(x.t.multicallCalls).toEqual([]);
  });
});
