import { computeSwapStep } from "./swap-math";
import { getSqrtRatioAtTick, MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_TICK } from "./tick-math";

/**
 * Exact swap simulation across tick boundaries — the pool's own `swap()` loop, offline.
 *
 * The virtual-reserve model (`x = L/√P`, `y = L·√P`) is EXACT between two initialized ticks. Its
 * only lie is continuing past them, where `liquidityNet` changes `L`. So the walk runs
 * `computeSwapStep` within each region and applies the boundary's `liquidityNet` when price crosses
 * it, which is precisely what `UniswapV3Pool.swap` does.
 *
 * WHAT THIS BUYS. Tier selection and pre-trade costing become local CPU instead of RPC. Today a
 * rebalance calls QuoterV2 across every fee tier, twice — up to 8 `simulateContract` round trips on
 * the latency-critical path between closing a position and re-minting it. It also makes "is this
 * swap worth doing?" a free question, which is the check that was missing when a bot burned hours of
 * swap fees re-attempting an unfundable mint.
 *
 * ACCURACY IS THE POINT. QuoterV2 is the reference implementation: run both on a real pool and they
 * must agree to the wei. If they do not, this model is wrong — see tracker/v3/__tests__/v3-conformance.live.test.ts.
 *
 * A result is only a quote when `status === "ok"`. A `window-exhausted` result carries no usable
 * output figure — the type deliberately gives it a different field name so it cannot be mistaken
 * for one.
 */

/** One initialized tick. `liquidityNet` is signed: added crossing up, subtracted crossing down. */
export interface TickLiquidity {
  tick: number;
  liquidityNet: bigint;
}

export interface WalkParams {
  sqrtPriceX96: bigint;
  tick: number;
  /** in-range liquidity at `tick` */
  liquidity: bigint;
  /** pool fee in hundredths of a bip — 2500 = 0.25% */
  fee: number;
  /** initialized ticks in any order; filtered and sorted here */
  ticks: TickLiquidity[];
  /**
   * The pool's tick spacing. REQUIRED, and not merely for validation.
   *
   * The pool does not step from one initialized tick to the next — it steps to whatever
   * `TickBitmap.nextInitializedTickWithinOneWord` returns, which is the next initialized tick OR the
   * edge of the current 256-bit word, whichever comes first. Word edges are a function of spacing,
   * so the walk cannot reproduce the pool's step boundaries without it. See `nextStop`.
   */
  tickSpacing: number;
  /** true = selling token0 for token1, which pushes price DOWN */
  zeroForOne: boolean;
  /** exact input amount, in raw base units */
  amountIn: bigint;
  /**
   * The ticks the caller knows, both bounds inclusive: every initialized tick inside is in `ticks`,
   * so the walk may cross empty space up to them. Without it, the outermost tick given ends what is
   * known.
   */
  window?: { lower: number; upper: number };
}

/** A complete simulation: every wei of input was priced against known liquidity. */
export interface WalkOk {
  status: "ok";
  amountIn: bigint;
  amountOut: bigint;
  /** fee paid, in the INPUT token */
  feeAmount: bigint;
  sqrtPriceX96After: bigint;
  tickAfter: number;
  initializedTicksCrossed: number;
}

/**
 * The known tick window ran out with input remaining.
 *
 * DELIBERATELY NOT NAMED `amountOut`, and deliberately a separate variant: this figure is NOT a
 * quote and must never reach a profitability calculation. An earlier version of this module called
 * it a "lower bound" and said so in the README. That was WRONG, and wrong in the dangerous
 * direction — measured on a controlled case, identical state and size:
 *
 *   window truncated here   332665999332665997
 *   next tick REMOVES liq   111617707014763916   <- the truncated figure OVERSTATES by ~3x
 *   next tick ADDS liq      431788137918779659   <- and understates here
 *
 * It is unbounded in BOTH directions, because an unknown tick may add or remove liquidity. And the
 * overstating case is the common one, since liquidity concentrates near spot and thins away from it.
 *
 * The correct response is to widen the window and walk again; failing that, ask the Quoter; failing
 * that, treat the size as unpriceable. `indicativeOut` exists for diagnostics only.
 */
export interface WalkWindowExhausted {
  status: "window-exhausted";
  /** how much of the input was priced before the window ran out */
  consumedIn: bigint;
  /** DIAGNOSTIC ONLY — unbounded in both directions. Never quote from this. */
  indicativeOut: bigint;
  /** how many initialized ticks the window held, to size the retry */
  ticksInWindow: number;
}

/** The size cannot be filled at all: liquidity is exhausted with input remaining. */
export interface WalkUnfillable {
  status: "unfillable";
  /**
   * When the walk ran out of liquidity part-way: what the pool itself would have swapped before stopping
   * (exact input stops at the price limit partially filled — Uniswap QuoterV2 returns this `amountOut`
   * rather than reverting). Absent for the degenerate cases (zero input, uninitialized price). NOT a quote
   * for the requested size.
   */
  partial?: { amountIn: bigint; amountOut: bigint };
}

export type WalkResult = WalkOk | WalkWindowExhausted | WalkUnfillable;

/**
 * Walk an exact-input swap.
 *
 * Narrow on `status` before using anything. Only "ok" carries a quote; "unfillable" means the size
 * cannot be filled at all (the "single position, price at its edge" case a naive estimate happily
 * quotes anyway), and "window-exhausted" means the answer is unknown, NOT that it is bounded.
 */
/**
 * The pool's own step boundary: the next initialized tick, or the edge of the current bitmap word.
 *
 * A FAITHFUL PORT OF `TickBitmap.nextInitializedTickWithinOneWord`, and the subtlety that makes this
 * function necessary at all: the pool stops at a word edge EVEN WHEN NO TICK THERE IS INITIALIZED.
 * It then takes another `computeSwapStep` from that edge. Because every step rounds independently,
 * splitting one span into two changes the result — measured at exactly one wei.
 *
 * That is not hypothetical. Walking straight from tick -63970 to -64050 on a live pool produced
 * 271144274507505840; going via the uninitialized word edge at -64000, as the pool does, produced
 * 271144274507505839 — the quoter's answer to the wei. Stepping only between initialized ticks made
 * every quote that traversed a word edge one wei generous, silently.
 */
function nextStop(
  tick: number,
  tickSpacing: number,
  zeroForOne: boolean,
  initialized: readonly number[]
): { tick: number; initialized: boolean } {
  const compressed = Math.floor(tick / tickSpacing);

  if (zeroForOne) {
    // Lowest tick still inside this word. `>> 8` is an arithmetic shift, which floors for negatives —
    // exactly what Solidity's int24 >> 8 does.
    const wordFloor = (compressed >> 8) << 8;
    const edge = wordFloor * tickSpacing;
    // Highest initialized tick at or below `tick` that is still inside this word.
    let best: number | null = null;
    for (const t of initialized) {
      if (t <= tick && t >= edge && (best === null || t > best)) best = t;
    }
    return best !== null ? { tick: best, initialized: true } : { tick: edge, initialized: false };
  }

  // Going up the pool searches from compressed + 1, so a tick AT the current tick is not a stop.
  const from = compressed + 1;
  const wordCeil = ((from >> 8) << 8) + 255;
  const edge = wordCeil * tickSpacing;
  let best: number | null = null;
  for (const t of initialized) {
    if (t > tick && t <= edge && (best === null || t < best)) best = t;
  }
  return best !== null ? { tick: best, initialized: true } : { tick: edge, initialized: false };
}

export function walkExactInput(p: WalkParams): WalkResult {
  const { zeroForOne, fee, tickSpacing } = p;
  if (p.amountIn <= 0n) return { status: "unfillable" };
  if (p.sqrtPriceX96 <= 0n) return { status: "unfillable" };
  if (!Number.isInteger(tickSpacing) || tickSpacing <= 0) {
    throw new Error(`walkExactInput: tickSpacing must be a positive integer (got ${tickSpacing})`);
  }

  const net = new Map<number, bigint>();
  for (const t of p.ticks) net.set(t.tick, t.liquidityNet);
  const known = [...net.keys()];

  // How far the caller's tick data is trustworthy. Beyond the window, or without one beyond the
  // outermost initialized tick, we know nothing, so the walk must report an exhausted window rather
  // than assume empty space.
  const bound = p.window
    ? zeroForOne ? p.window.lower : p.window.upper
    : known.length
      ? zeroForOne
        ? Math.min(...known)
        : Math.max(...known)
      : p.tick;

  let sqrtPriceX96 = p.sqrtPriceX96;
  let liquidity = p.liquidity;
  let remaining = p.amountIn;
  let amountOut = 0n;
  let feeAmount = 0n;
  let crossed = 0;
  let tick = p.tick;

  // One iteration per step the pool would take. Bounded so a malformed window cannot spin: each
  // iteration strictly advances `tick` by at least one, and the window is finite.
  const MAX_STEPS = 100_000;
  let steps = 0;

  while (remaining > 0n) {
    if (++steps > MAX_STEPS) return { status: "window-exhausted", consumedIn: p.amountIn - remaining, indicativeOut: amountOut, ticksInWindow: p.ticks.length };

    // Past the outermost tick we were given, the window is spent — not empty.
    if (zeroForOne ? tick < bound : tick >= bound) break;

    const stop = nextStop(tick, tickSpacing, zeroForOne, known);
    // The pool clamps a word edge beyond the tick range to MIN_TICK/MAX_TICK (the bitmap does not know
    // the range), and the quoter's implied price limit is MIN_SQRT_RATIO + 1 / MAX_SQRT_RATIO − 1: at
    // the very edge of the price range the swap stops there, partially filled.
    if (stop.tick < MIN_TICK) stop.tick = MIN_TICK;
    else if (stop.tick > MAX_TICK) stop.tick = MAX_TICK;
    // a step to a stop outside the window could pass an initialized tick the caller does not know
    if (p.window && (zeroForOne ? stop.tick < p.window.lower : stop.tick > p.window.upper)) break;
    const limit = zeroForOne ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n;
    const tickPrice = getSqrtRatioAtTick(stop.tick);
    const target = zeroForOne ? (tickPrice < limit ? limit : tickPrice) : tickPrice > limit ? limit : tickPrice;
    const atLimit = target === limit;

    if (liquidity > 0n) {
      const step = computeSwapStep(sqrtPriceX96, target, liquidity, remaining, fee);
      sqrtPriceX96 = step.sqrtRatioNextX96;
      remaining -= step.amountIn + step.feeAmount;
      amountOut += step.amountOut;
      feeAmount += step.feeAmount;

      // Stopped short of the boundary: all input is spent, nothing to cross.
      if (sqrtPriceX96 !== target) {
        return {
          status: "ok",
          amountIn: p.amountIn - remaining,
          amountOut,
          feeAmount,
          sqrtPriceX96After: sqrtPriceX96,
          tickAfter: tick,
          initializedTicksCrossed: crossed,
        };
      }
    } else {
      // A dead region: no liquidity to trade against, so price jumps straight to the boundary.
      sqrtPriceX96 = target;
    }
    // Reached the end of the price range with input left: the pool stops here, partially filled.
    if (atLimit && remaining > 0n) return { status: "unfillable", partial: { amountIn: p.amountIn - remaining, amountOut } };

    // Only an INITIALIZED tick moves liquidity. A word edge is just a step boundary.
    if (stop.initialized) {
      liquidity += zeroForOne ? -net.get(stop.tick)! : net.get(stop.tick)!;
      if (liquidity < 0n) liquidity = 0n; // real pools never go negative; guard a bad tick window
      crossed++;
    }
    // Below its own tick, a position is no longer active — hence the -1 going down.
    tick = zeroForOne ? stop.tick - 1 : stop.tick;
  }

  if (remaining > 0n) {
    if (liquidity <= 0n) return { status: "unfillable", partial: { amountIn: p.amountIn - remaining, amountOut } };

    // Price what is left against the last known region purely so the caller can size a retry. This
    // is NOT a quote — see WalkWindowExhausted for why it is unbounded in both directions.
    const edge = getSqrtRatioAtTick(zeroForOne ? MIN_TICK : MAX_TICK);
    const step = computeSwapStep(sqrtPriceX96, edge, liquidity, remaining, fee);
    remaining -= step.amountIn + step.feeAmount;

    return {
      status: "window-exhausted",
      consumedIn: p.amountIn - remaining,
      indicativeOut: amountOut + step.amountOut,
      ticksInWindow: p.ticks.length,
    };
  }

  return {
    status: "ok",
    amountIn: p.amountIn,
    amountOut,
    feeAmount,
    sqrtPriceX96After: sqrtPriceX96,
    tickAfter: tick,
    initializedTicksCrossed: crossed,
  };
}
