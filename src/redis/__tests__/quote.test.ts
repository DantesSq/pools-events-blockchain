import { describe, expect, it } from "bun:test";
import type { V2TrackedState } from "@/tracker/v2/state";
import { quoteExactInput } from "../client/quote";
import { parsePool, type WireSolidlyPool } from "../contract";
import { solidlyRecord, type PoolFacts } from "../records";

const FACTORY = "0x420dd381b31aef6683db6b902084cb0ffece40da";
const TOKEN0 = `0x${"01".repeat(20)}`;
const TOKEN1 = `0x${"02".repeat(20)}`;

type Measured = {
  pool: string; stable: boolean; feeBps: number; decimals: [number, number]; reserves: [bigint, bigint];
  /** what the pool's own `getAmountOut` answered for a thousandth of each reserve, token0 in and then token1 in */
  outs: [bigint, bigint];
};

/** Aerodrome on Base at block 72,035,617, read on 2026-12-18: reserves, the factory's `getFee` and the pools' own answers. */
const MEASURED: Measured[] = [
  { pool: "WETH/USDC volatile", stable: false, feeBps: 30, decimals: [18, 6], reserves: [125682729446056442925n, 181161806564n], outs: [180438424n, 125180875824505906n] },
  { pool: "WETH/USDC stable", stable: true, feeBps: 5, decimals: [18, 6], reserves: [1960769456791000807n, 8460563524n], outs: [2816901n, 5867632906564235n] },
  { pool: "WETH/AERO volatile", stable: false, feeBps: 100, decimals: [18, 18], reserves: [147907337777106625987n, 597122519466978099930032n], outs: [590566633305336033325n, 146283443789983476n] },
  { pool: "WETH/AERO stable", stable: true, feeBps: 200, decimals: [18, 18], reserves: [209064128143750919n, 2556882212322915844456n], outs: [834702924375158434n, 613445779539045n] },
  { pool: "USDC/AERO volatile", stable: false, feeBps: 30, decimals: [6, 18], reserves: [1192437304708n, 3333939405877810026772810n], outs: [3320626923193481467725n, 1187675879n] },
  { pool: "USDC/AERO stable", stable: true, feeBps: 200, decimals: [6, 18], reserves: [2372818748n, 19214190342306651470392n], outs: [6526628989365746464n, 6693038n] },
  { pool: "WETH/cbBTC volatile", stable: false, feeBps: 30, decimals: [18, 8], reserves: [22574252958139870964n, 72981080n], outs: [72689n, 22484380020817404n] },
  { pool: "USDC/cbBTC volatile", stable: false, feeBps: 30, decimals: [6, 8], reserves: [1877291742n, 4222192n], outs: [4205n, 1870006n] },
];

/** The record as a reader holds it: made by the publisher's own function, through JSON and the contract's parser. */
function wired({ stable, feeBps, decimals, reserves }: Pick<Measured, "stable" | "feeBps" | "decimals" | "reserves">): WireSolidlyPool {
  const facts: PoolFacts = {
    chain: "BASE", stream: "v2", id: `0x${"aa".repeat(20)}`, protocol: "aerodrome", source: FACTORY,
    token0: { address: TOKEN0, decimals: decimals[0], symbol: null }, token1: { address: TOKEN1, decimals: decimals[1], symbol: null },
  };
  const state: V2TrackedState = { reserve0: reserves[0], reserve1: reserves[1], blockNumber: 72_035_617n };
  const record = parsePool(JSON.stringify(solidlyRecord(facts, state, { stable, feeBps })));
  if (record?.family !== "solidly") throw new Error("not read back as a solidly record");
  return record;
}

describe("a solidly record's quote", () => {
  for (const measured of MEASURED) {
    it(`is the pool's own answer to the wei: ${measured.pool}, fee ${measured.feeBps}`, () => {
      const record = wired(measured);
      expect(quoteExactInput(record, TOKEN0, measured.reserves[0] / 1_000n)).toEqual({ status: "ok", amountOut: measured.outs[0] });
      expect(quoteExactInput(record, TOKEN1, measured.reserves[1] / 1_000n)).toEqual({ status: "ok", amountOut: measured.outs[1] });
    });
  }

  it("is not Uniswap's for the same reserves and fee: the reason the record has a family of its own", () => {
    const [measured] = MEASURED;
    const record = wired(measured!);
    const asV2 = { ...record, family: "v2" as const };
    const amountIn = measured!.reserves[1] / 1_000n;
    expect(quoteExactInput(asV2, TOKEN1, amountIn)).not.toEqual(quoteExactInput(record, TOKEN1, amountIn));
  });

  it("takes the curve from the record: a pair's two pools price the same reserves apart", () => {
    const pair = { feeBps: 5, decimals: [18, 6] as [number, number], reserves: [10n ** 21n, 10n ** 9n] as [bigint, bigint] };
    const stable = quoteExactInput(wired({ ...pair, stable: true }), TOKEN0, 10n ** 18n);
    const volatile = quoteExactInput(wired({ ...pair, stable: false }), TOKEN0, 10n ** 18n);
    expect(stable.status).toBe("ok");
    expect(volatile.status).toBe("ok");
    expect(stable).not.toEqual(volatile);
  });

  it("answers unfillable, and does not throw, where the pool's own arithmetic would revert", () => {
    const stable = wired(MEASURED[3]!);
    expect(quoteExactInput(stable, TOKEN0, 2n ** 250n)).toEqual({ status: "unfillable" });
    expect(quoteExactInput(stable, TOKEN1, 2n ** 250n)).toEqual({ status: "unfillable" });
  });

  it("answers unfillable for no amount, and refuses a token that is not the pool's", () => {
    const record = wired(MEASURED[1]!);
    expect(quoteExactInput(record, TOKEN0, 0n)).toEqual({ status: "unfillable" });
    expect(quoteExactInput(record, TOKEN1, -1n)).toEqual({ status: "unfillable" });
    expect(() => quoteExactInput(record, `0x${"03".repeat(20)}`, 1n)).toThrow("is not a token of pool");
  });
});
