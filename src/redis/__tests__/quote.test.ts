import { describe, expect, it } from "bun:test";
import { getSqrtRatioAtTick } from "@/pools/clmm/tick-math";
import type { AlgebraTrackedState } from "@/tracker/algebra/state";
import type { V2TrackedState } from "@/tracker/v2/state";
import { quoteExactInput } from "../client/quote";
import { parsePool, type WireAlgebraPool, type WireCamelotPool, type WireSolidlyPool, type WireSolidlyV1Pool } from "../contract";
import { algebraRecord, camelotRecord, solidlyRecord, solidlyV1Record, type PoolFacts } from "../records";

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

/** Ramses V2 on Arbitrum One (2026-12-22, head 535,698,359–535,698,792): reserves, factory.pairFee and pair.getAmountOut for 0.1% of each reserve. */
const RAMSES_MEASURED: Measured[] = [
  { pool: "WETH/USDC volatile", stable: false, feeBps: 30, decimals: [18, 6], reserves: [293770390350132107n, 430656174n], outs: [428936n, 292597900512465n] },
  { pool: "WETH/USDC.e volatile", stable: false, feeBps: 100, decimals: [18, 6], reserves: [71275237730024119n, 104158868n], outs: [103015n, 70492506823142n] },
  { pool: "USDC/USDC.e stable", stable: true, feeBps: 5, decimals: [6, 6], reserves: [35224n, 40429n], outs: [35n, 39n] },
  { pool: "DAI/USDC.e stable", stable: true, feeBps: 5, decimals: [18, 6], reserves: [90961055265404340n, 96784n], outs: [90n, 95993982328209n] },
  { pool: "WETH/RAM volatile", stable: false, feeBps: 200, decimals: [18, 18], reserves: [656975184814890127n, 6036332548642081708976152n], outs: [5909814279675164614305n, 643205339885504n] },
  { pool: "WETH/RAM stable", stable: true, feeBps: 75, decimals: [18, 18], reserves: [141261120066698n, 4333544914683041376574n], outs: [1432733221947685875n, 419771463115n] },
  { pool: "WETH/ARB stable", stable: true, feeBps: 5, decimals: [18, 18], reserves: [4154203462185n, 163473599926712382n], outs: [54427688979237n, 12431520052n] },
  { pool: "wstETH/WETH stable", stable: true, feeBps: 5, decimals: [18, 18], reserves: [90436439546011n, 246544330972927n], outs: [57972177297n, 189696843577n] },
];

function wiredSolidlyV1({ stable, feeBps, decimals, reserves }: Pick<Measured, "stable" | "feeBps" | "decimals" | "reserves">): WireSolidlyV1Pool {
  const facts: PoolFacts = {
    chain: "ARBITRUM", stream: "v2", id: `0x${"bb".repeat(20)}`, protocol: "ramses", source: "0xaaa20d08e59f6561f242b08513d36266c5a29415",
    token0: { address: TOKEN0, decimals: decimals[0], symbol: null }, token1: { address: TOKEN1, decimals: decimals[1], symbol: null },
  };
  const state: V2TrackedState = { reserve0: reserves[0], reserve1: reserves[1], blockNumber: 535_698_792n };
  const record = parsePool(JSON.stringify(solidlyV1Record(facts, state, { stable, feeBps })));
  if (record?.family !== "solidly-v1") throw new Error("not read back as a solidly-v1 record");
  return record;
}

describe("a solidly-v1 (Ramses V2) record's quote", () => {
  for (const measured of RAMSES_MEASURED) {
    it(`matches Ramses V2 on Arbitrum to the wei: ${measured.pool}, fee ${measured.feeBps}`, () => {
      const record = wiredSolidlyV1(measured);
      expect(quoteExactInput(record, TOKEN0, measured.reserves[0] / 1_000n)).toEqual({ status: "ok", amountOut: measured.outs[0] });
      expect(quoteExactInput(record, TOKEN1, measured.reserves[1] / 1_000n)).toEqual({ status: "ok", amountOut: measured.outs[1] });
    });
  }

  it("differs from Aerodrome's solidly v2 solver on live Ramses stable pools (why solidly-v1 is its own wire family)", () => {
    const wstethWeth = RAMSES_MEASURED.find((m) => m.pool === "wstETH/WETH stable")!;
    const v1 = wiredSolidlyV1(wstethWeth);
    const asAero = { ...v1, family: "solidly" as const };
    expect(quoteExactInput(v1, TOKEN0, wstethWeth.reserves[0] / 1_000n)).toEqual({ status: "ok", amountOut: 57972177297n });
    expect(quoteExactInput(asAero, TOKEN0, wstethWeth.reserves[0] / 1_000n)).not.toEqual({ status: "ok", amountOut: 57972177297n });
  });
});

type CamelotMeasured = {
  pool: string; stable: boolean; fee0: number; fee1: number; decimals: [number, number]; reserves: [bigint, bigint];
  outs: [bigint, bigint];
};

/** Camelot V2 on Arbitrum One (2026-12-22, head 535,698,930): reserves, stableSwap, directional fees/100k, and pair.getAmountOut for 0.1% of each reserve. */
const CAMELOT_MEASURED: CamelotMeasured[] = [
  { pool: "WETH/USDC volatile (300/300)", stable: false, fee0: 300, fee1: 300, decimals: [18, 6], reserves: [155286106133827576n, 228705573n], outs: [227792n, 154665658652722n] },
  { pool: "wstLINK/USDC.e volatile (300/300)", stable: false, fee0: 300, fee1: 300, decimals: [18, 6], reserves: [184856846316963194682n, 1685876353n], outs: [1679144n, 184118670911114351n] },
  { pool: "USDC/USDC.e stable (0.1 bps)", stable: true, fee0: 1, fee1: 1, decimals: [6, 6], reserves: [3155538695n, 3267976812n], outs: [3155538n, 3267905n] },
  { pool: "DAI/USDC.e stable (0.5 bps)", stable: true, fee0: 5, fee1: 5, decimals: [18, 6], reserves: [1007400778634835536366n, 919995353n], outs: [1007155n, 920116263913098996n] },
  { pool: "wstETH/WETH stable (0.5 bps)", stable: true, fee0: 5, fee1: 5, decimals: [18, 18], reserves: [6525554487794130010n, 18643727255098542171n], outs: [8161590383499465n, 14885967619159150n] },
];

function wiredCamelot({ stable, fee0, fee1, decimals, reserves }: Pick<CamelotMeasured, "stable" | "fee0" | "fee1" | "decimals" | "reserves">): WireCamelotPool {
  const facts: PoolFacts = {
    chain: "ARBITRUM", stream: "v2", id: `0x${"cc".repeat(20)}`, protocol: "camelot", source: "0x6eccab422d763ac031210895c81787e87b43a652",
    token0: { address: TOKEN0, decimals: decimals[0], symbol: null }, token1: { address: TOKEN1, decimals: decimals[1], symbol: null },
  };
  const state: V2TrackedState = { reserve0: reserves[0], reserve1: reserves[1], blockNumber: 535_698_930n };
  const record = parsePool(JSON.stringify(camelotRecord(facts, state, { stable, fee0, fee1 })));
  if (record?.family !== "camelot") throw new Error("not read back as a camelot record");
  return record;
}

describe("a camelot record's quote", () => {
  for (const measured of CAMELOT_MEASURED) {
    it(`matches Camelot V2 on Arbitrum to the wei: ${measured.pool}`, () => {
      const record = wiredCamelot(measured);
      expect(quoteExactInput(record, TOKEN0, measured.reserves[0] / 1_000n)).toEqual({ status: "ok", amountOut: measured.outs[0] });
      expect(quoteExactInput(record, TOKEN1, measured.reserves[1] / 1_000n)).toEqual({ status: "ok", amountOut: measured.outs[1] });
    });
  }

  it("applies fee0 when selling token0 and fee1 when selling token1 on asymmetric pairs", () => {
    const sym = wiredCamelot({ stable: false, fee0: 300, fee1: 300, decimals: [18, 18], reserves: [10n ** 21n, 10n ** 21n] });
    const asym = wiredCamelot({ stable: false, fee0: 300, fee1: 500, decimals: [18, 18], reserves: [10n ** 21n, 10n ** 21n] });
    const inAmt = 10n ** 19n;
    // token0 -> token1 uses fee0 (300) in both
    expect(quoteExactInput(asym, TOKEN0, inAmt)).toEqual(quoteExactInput(sym, TOKEN0, inAmt));
    // token1 -> token0 uses fee1 (500 vs 300)
    const asymOut1 = quoteExactInput(asym, TOKEN1, inAmt);
    const symOut1 = quoteExactInput(sym, TOKEN1, inAmt);
    expect(asymOut1.status).toBe("ok");
    expect(symOut1.status).toBe("ok");
    if (asymOut1.status === "ok" && symOut1.status === "ok") {
      expect(asymOut1.amountOut).toBeLessThan(symOut1.amountOut);
    }
  });
});

function wiredAlgebra(opts: {
  feeZto: number; feeOtz: number; tickStepMode: WireAlgebraPool["tickStepMode"]; tick?: number;
}): WireAlgebraPool {
  const tick = opts.tick ?? -203365;
  const band = {
    lower: -204288,
    upper: -202241,
    ticks: new Map([
      [-203500, { liquidityGross: 10n ** 20n, liquidityNet: 10n ** 20n }],
      [-203000, { liquidityGross: 10n ** 20n, liquidityNet: -(10n ** 20n) }],
    ]),
    sorted: [-203500, -203000],
  };
  const facts: PoolFacts = {
    chain: "ARBITRUM",
    stream: "algebra",
    id: `0x${"dd".repeat(20)}`,
    protocol: opts.tickStepMode === "raw-bitmap" ? "camelot-v3" : "camelot-v4",
    source: "0x1a3c9b1d2f0529d97f2afc5136cc23e58f1fd35b",
    token0: { address: TOKEN0, decimals: 18, symbol: "WETH" },
    token1: { address: TOKEN1, decimals: 6, symbol: "USDC" },
  };
  const state: AlgebraTrackedState = {
    sqrtPriceX96: getSqrtRatioAtTick(tick) + 10n ** 18n,
    tick,
    tickSpacing: 10,
    feeZto: opts.feeZto,
    feeOtz: opts.feeOtz,
    liquidity: 10n ** 21n,
    blockNumber: 535_709_301n,
    band,
  };
  const record = parsePool(JSON.stringify(algebraRecord(facts, state, band, opts.tickStepMode)));
  if (record?.family !== "algebra") throw new Error("not read back as an algebra record");
  return record;
}

describe("an algebra record's quote", () => {
  it("applies directional feeZto (0->1) and feeOtz (1->0) independently", () => {
    const sym = wiredAlgebra({ feeZto: 100, feeOtz: 100, tickStepMode: "raw-bitmap" });
    const asym = wiredAlgebra({ feeZto: 100, feeOtz: 499, tickStepMode: "raw-bitmap" });
    const in0 = 10n ** 18n;
    const in1 = 10n ** 9n;
    expect(quoteExactInput(asym, TOKEN0, in0)).toEqual(quoteExactInput(sym, TOKEN0, in0));
    const asymOut1 = quoteExactInput(asym, TOKEN1, in1);
    const symOut1 = quoteExactInput(sym, TOKEN1, in1);
    expect(asymOut1.status).toBe("ok");
    expect(symOut1.status).toBe("ok");
    if (asymOut1.status === "ok" && symOut1.status === "ok") {
      expect(asymOut1.amountOut).toBeLessThan(symOut1.amountOut);
    }
  });

  it("supports compressed (v1.8), raw-bitmap (v1.9), and linked-list (Integral) step modes and reports beyond-band", () => {
    const v18 = wiredAlgebra({ feeZto: 897, feeOtz: 897, tickStepMode: "compressed" });
    const v19 = wiredAlgebra({ feeZto: 100, feeOtz: 499, tickStepMode: "raw-bitmap" });
    const integral = wiredAlgebra({ feeZto: 100, feeOtz: 499, tickStepMode: "linked-list" });
    expect(quoteExactInput(v18, TOKEN0, 10n ** 18n).status).toBe("ok");
    expect(quoteExactInput(v19, TOKEN0, 10n ** 18n).status).toBe("ok");
    expect(quoteExactInput(integral, TOKEN0, 10n ** 18n).status).toBe("ok");
    expect(quoteExactInput(v18, TOKEN0, 10n ** 30n)).toEqual({ status: "beyond-band" });
    expect(quoteExactInput(v19, TOKEN0, 10n ** 30n)).toEqual({ status: "beyond-band" });
    expect(quoteExactInput(integral, TOKEN0, 10n ** 30n)).toEqual({ status: "beyond-band" });
  });
});
