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
});
