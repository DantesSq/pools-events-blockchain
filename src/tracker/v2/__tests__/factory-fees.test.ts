import { describe, expect, it } from "bun:test";
import type { Address } from "viem";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import type { TokenPairPool } from "../../db/repositories/pools";
import { branch, chainHarness, hash, type MulticallQuery } from "../../state/__tests__/fixtures/chain";
import { FactoryFees } from "../fees/factory-fees";

const WETH: Address = "0x4200000000000000000000000000000000000006";
const USDC: Address = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const { deployment: aerodrome } = resolveV2Venue("aerodrome", "BASE");
const { deployment: uniswap } = resolveV2Venue("uniswap", "BASE");
const FACTORY = aerodrome.factory.toLowerCase() as Address;
/** the two WETH/USDC pools measured on 2026-12-18, and Uniswap's pair of the same tokens */
const VOLATILE: Address = "0xcdac0d6c6c59727a65f871236188350531885c43";
const STABLE: Address = "0x3548029694fbb241d45fb24ba0cd9c9d4e745f16";
const UNISWAP_PAIR: Address = "0x88a43bbdf9d098eec7bceda4e2494615dfd9bb9c";
const STRANGER: Address = `0x${"5e".repeat(20)}`;

const row = (poolId: Address, protocol = "aerodrome", sourceAddress = FACTORY): TokenPairPool =>
  ({ poolId, sourceAddress, protocol, token0: WETH, token1: USDC, tickSpacing: null, hooks: null, fee: null });
const rows = [row(VOLATILE), row(STABLE), row(UNISWAP_PAIR, "uniswap", uniswap.factory.toLowerCase() as Address)];
const at = (number: bigint) => ({ number, hash: hash(`at:${number}`) });

/** the factory's answers per pool: a number is its fee, "revert" a failed call; a pool absent here fails too */
function setup(chain: "BASE" | "ETH" = "BASE") {
  const t = chainHarness(branch(1));
  const answers = new Map<Address, bigint | "revert">([[VOLATILE, 30n], [STABLE, 5n]]);
  const asked: MulticallQuery[] = [];
  const warnings: string[] = [];
  let down = false;
  t.onMulticall((query) => {
    if (down) throw new Error("endpoint down");
    asked.push(query);
    return query.contracts.map(({ args }) => {
      const answer = answers.get(args![0] as Address);
      return typeof answer === "bigint" ? { status: "success", result: answer } : { status: "failure", error: new Error("execution reverted") };
    });
  });
  const fees = new FactoryFees({
    pool: t.pool, config: { chain, multicall3: t.config.multicall3, blockTimeMs: chain === "BASE" ? 200 : 12_000 },
    log: { warn: (message: string) => { warnings.push(message); } },
  });
  return { t, fees, answers, asked, warnings, setDown: (value: boolean) => { down = value; } };
}

const calls = (query: MulticallQuery) => query.contracts.map(({ address, functionName, args }) => [address.toLowerCase(), functionName, ...args!]);

describe("factory fees", () => {
  it("reads every Aerodrome pool's fee from its factory at the cursor, each with its own curve, and no other protocol's", async () => {
    const x = setup();
    await x.fees.update([VOLATILE, STABLE, UNISWAP_PAIR], () => rows, at(1_000n));
    expect(x.asked).toHaveLength(1);
    expect(x.asked[0]!.blockNumber).toBe(1_000n);
    expect(calls(x.asked[0]!)).toEqual([[FACTORY, "getFee", VOLATILE, false], [FACTORY, "getFee", STABLE, true]]);
    expect(x.fees.get(VOLATILE)).toEqual({ stable: false, feeBps: 30 });
    expect(x.fees.get(STABLE)).toEqual({ stable: true, feeBps: 5 });
    expect(x.fees.get(UNISWAP_PAIR)).toBeUndefined();
    expect(x.warnings).toEqual([]);
  });

  it("reads them all again a minute of blocks later and not before; an unchanged fee stays the very object", async () => {
    const x = setup();
    let registryReads = 0;
    const registry = () => { registryReads += 1; return rows; };
    await x.fees.update([VOLATILE, STABLE], registry, at(1_000n));
    const [volatile, stable] = [x.fees.get(VOLATILE), x.fees.get(STABLE)];
    x.answers.set(VOLATILE, 100n);
    // Base makes 300 blocks a minute
    for (const number of [1_010n, 1_299n]) await x.fees.update([VOLATILE, STABLE], registry, at(number));
    expect(x.asked).toHaveLength(1);
    expect(x.fees.get(VOLATILE)).toBe(volatile);

    await x.fees.update([VOLATILE, STABLE], registry, at(1_300n));
    expect(x.asked).toHaveLength(2);
    expect(x.asked[1]!.contracts).toHaveLength(2);
    expect(x.fees.get(VOLATILE)).toEqual({ stable: false, feeBps: 100 });
    expect(x.fees.get(VOLATILE)).not.toBe(volatile);
    expect(x.fees.get(STABLE)).toBe(stable);
    await x.fees.update([VOLATILE, STABLE], registry, at(1_599n));
    expect(x.asked).toHaveLength(2);
    // the registry is asked only for a pool that is new here
    expect(registryReads).toBe(1);
  });

  it("reads a pool that arrives between two reads at once, alone, and forgets one the stream dropped", async () => {
    const x = setup();
    await x.fees.update([VOLATILE], () => rows, at(1_000n));
    await x.fees.update([VOLATILE, STABLE], () => rows, at(1_010n));
    expect(calls(x.asked[1]!)).toEqual([[FACTORY, "getFee", STABLE, true]]);
    expect(x.fees.get(STABLE)).toEqual({ stable: true, feeBps: 5 });

    await x.fees.update([STABLE], () => rows, at(1_020n));
    expect(x.fees.get(VOLATILE)).toBeUndefined();
    expect(x.asked).toHaveLength(2);
    await x.fees.update([VOLATILE, STABLE], () => rows, at(1_030n));
    expect(calls(x.asked[2]!)).toEqual([[FACTORY, "getFee", VOLATILE, false]]);
  });

  it("waits for the registry to give a pool it does not hold yet", async () => {
    const x = setup();
    await x.fees.update([VOLATILE], () => [], at(1_000n));
    expect(x.asked).toEqual([]);
    await x.fees.update([VOLATILE], () => rows, at(1_010n));
    expect(x.fees.get(VOLATILE)).toEqual({ stable: false, feeBps: 30 });
  });

  it("keeps the fees it had when a read fails, without throwing, and reads again on the next call", async () => {
    const x = setup();
    await x.fees.update([VOLATILE, STABLE], () => rows, at(1_000n));
    const volatile = x.fees.get(VOLATILE);
    x.setDown(true);
    await x.fees.update([VOLATILE, STABLE], () => rows, at(1_300n));
    expect(x.fees.get(VOLATILE)).toBe(volatile);
    expect(x.warnings).toHaveLength(1);
    expect(x.warnings[0]).toContain("2 fees not read at 1300");

    x.setDown(false);
    x.answers.set(VOLATILE, 100n);
    await x.fees.update([VOLATILE, STABLE], () => rows, at(1_310n));
    expect(x.asked.at(-1)!.blockNumber).toBe(1_310n);
    expect(x.asked.at(-1)!.contracts).toHaveLength(2);
    expect(x.fees.get(VOLATILE)).toEqual({ stable: false, feeBps: 100 });
    // the minute counts from the read that succeeded
    await x.fees.update([VOLATILE, STABLE], () => rows, at(1_600n));
    expect(x.asked.at(-1)!.blockNumber).toBe(1_310n);
    await x.fees.update([VOLATILE, STABLE], () => rows, at(1_610n));
    expect(x.asked.at(-1)!.blockNumber).toBe(1_610n);
  });

  for (const [name, answer] of [["reverts", "revert"], ["is no fee the curve takes", 10_000n]] as const) {
    it(`drops the fee of a pool whose call ${name}, and asks again only with the next read of all`, async () => {
      const x = setup();
      await x.fees.update([VOLATILE, STABLE], () => rows, at(1_000n));
      x.answers.set(VOLATILE, answer);
      await x.fees.update([VOLATILE, STABLE], () => rows, at(1_300n));
      expect(x.fees.get(VOLATILE)).toBeUndefined();
      expect(x.fees.get(STABLE)).toEqual({ stable: true, feeBps: 5 });
      await x.fees.update([VOLATILE, STABLE], () => rows, at(1_310n));
      expect(x.asked).toHaveLength(2);

      x.answers.set(VOLATILE, 30n);
      await x.fees.update([VOLATILE, STABLE], () => rows, at(1_600n));
      expect(x.asked).toHaveLength(3);
      expect(x.fees.get(VOLATILE)).toEqual({ stable: false, feeBps: 30 });
    });
  }

  it("takes a fee of zero: the factory answers it for a pool it made free", async () => {
    const x = setup();
    x.answers.set(VOLATILE, 0n);
    await x.fees.update([VOLATILE], () => rows, at(1_000n));
    expect(x.fees.get(VOLATILE)).toEqual({ stable: false, feeBps: 0 });
  });

  it("reads them all again when the cursor falls below the block of its last read", async () => {
    const x = setup();
    await x.fees.update([VOLATILE], () => rows, at(1_000n));
    await x.fees.update([VOLATILE], () => rows, at(990n));
    expect(x.asked.map(({ blockNumber }) => blockNumber)).toEqual([1_000n, 990n]);
  });

  it("reads no fee for a pool that is neither of its pair's two: the volatile curve is no default", async () => {
    const x = setup();
    await x.fees.update([STRANGER], () => [row(STRANGER)], at(1_000n));
    expect(x.asked).toEqual([]);
    expect(x.fees.get(STRANGER)).toBeUndefined();
    expect(x.warnings).toEqual([`[fees] BASE: ${STRANGER} is neither pool of its pair; no fee is read for it`]);
    await x.fees.update([STRANGER], () => { throw new Error("asked again"); }, at(1_300n));
    expect(x.asked).toEqual([]);
  });

  it("sends nothing and asks the registry nothing on a chain without such a protocol", async () => {
    const x = setup("ETH");
    await x.fees.update([VOLATILE], () => { throw new Error("registry asked"); }, at(1_000n));
    expect(x.t.multicallCalls).toEqual([]);
    expect(x.fees.get(VOLATILE)).toBeUndefined();
  });

  it("on Arbitrum polls Ramses V2 pairFee (resolving historical CREATE2 hashes) and Camelot V2 stableSwap + directional getReserves in one multicall", async () => {
    const arbWeth: Address = "0x82af49447d8a07e3bd95bd0d56f35241523fbab1";
    const arbUsdc: Address = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
    const arbUsdce: Address = "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8";
    const { deployment: ramses } = resolveV2Venue("ramses", "ARBITRUM");
    const { deployment: camelot } = resolveV2Venue("camelot", "ARBITRUM");
    const ramsesFactory = ramses.factory.toLowerCase() as Address;
    const camelotFactory = camelot.factory.toLowerCase() as Address;
    // historical Ramses WETH/USDC volatile & USDC/USDC.e stable
    const ramsesV: Address = "0xea8cb16d47310d0f8c04a81ba1c6b000696ddbf9";
    const ramsesS: Address = "0x689101f121ce1db8cdcbcf0d1e0311522c461159";
    const camelotV: Address = "0x54b26faf3671677c19f70c4b879a6f7b898f732c";
    const camelotS: Address = "0xc1ad239594c165bd4d8847d281232172a4520818";

    const arbRows: TokenPairPool[] = [
      { poolId: ramsesV, sourceAddress: ramsesFactory, protocol: "ramses", token0: arbWeth, token1: arbUsdc, tickSpacing: null, hooks: null, fee: null },
      { poolId: ramsesS, sourceAddress: ramsesFactory, protocol: "ramses", token0: arbUsdc, token1: arbUsdce, tickSpacing: null, hooks: null, fee: null },
      { poolId: camelotV, sourceAddress: camelotFactory, protocol: "camelot", token0: arbWeth, token1: arbUsdc, tickSpacing: null, hooks: null, fee: null },
      { poolId: camelotS, sourceAddress: camelotFactory, protocol: "camelot", token0: arbUsdc, token1: arbUsdce, tickSpacing: null, hooks: null, fee: null },
    ];

    const t = chainHarness(branch(1));
    const asked: MulticallQuery[] = [];
    let camFee0 = 300;
    let camFee1 = 500;
    t.onMulticall((query) => {
      asked.push(query);
      return query.contracts.map(({ address, functionName, args }) => {
        if (functionName === "pairFee") {
          const p = (args![0] as string).toLowerCase();
          return { status: "success", result: p === ramsesV ? 30n : 5n };
        }
        if (functionName === "stableSwap") return { status: "success", result: address.toLowerCase() === camelotS };
        if (functionName === "getReserves") {
          return address.toLowerCase() === camelotS
            ? { status: "success", result: [100n, 100n, 1, 1] }
            : { status: "success", result: [100n, 200n, camFee0, camFee1] };
        }
        return { status: "failure", error: new Error("unexpected") };
      });
    });

    const fees = new FactoryFees({
      pool: t.pool, config: { chain: "ARBITRUM", multicall3: t.config.multicall3, blockTimeMs: 300 },
    });
    await fees.update([ramsesV, ramsesS, camelotV, camelotS], () => arbRows, at(1_000n));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.contracts.map(({ address, functionName, args }) => [address.toLowerCase(), functionName, ...(args ?? [])])).toEqual([
      [ramsesFactory, "pairFee", ramsesV],
      [ramsesFactory, "pairFee", ramsesS],
      [camelotV, "stableSwap"],
      [camelotV, "getReserves"],
      [camelotS, "stableSwap"],
      [camelotS, "getReserves"],
    ]);
    expect(fees.get(ramsesV)).toEqual({ stable: false, feeBps: 30 });
    expect(fees.get(ramsesS)).toEqual({ stable: true, feeBps: 5 });
    expect(fees.get(camelotV)).toEqual({ stable: false, fee0: 300, fee1: 500 });
    expect(fees.get(camelotS)).toEqual({ stable: true, fee0: 1, fee1: 1 });

    // unchanged Camelot fee preserves object identity; out-of-range fee (>= 100_000) withdraws the record
    const camSObj = fees.get(camelotS);
    camFee0 = 100_000;
    await fees.update([ramsesV, ramsesS, camelotV, camelotS], () => arbRows, at(1_200n));
    expect(fees.get(camelotS)).toBe(camSObj);
    expect(fees.get(camelotV)).toBeUndefined();
  });
});
