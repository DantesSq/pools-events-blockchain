import { computeSwapStep } from "./swap-math";
import { getSqrtRatioAtTick, MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_TICK } from "./tick-math";

/**
 * Exact CLMM swap simulation across tick boundaries — shared by Uniswap V3 forks, Algebra 1.9,
 * and Algebra Integral.
 *
 * Three tick-traversal geometries are supported via `stepMode`:
 * - `"compressed"` (default, Uniswap V3 / Pancake V3 / Ramses V2-V3): stops at compressed 256-tick
 *   bitmap word edges (`Math.floor(tick / tickSpacing) >> 8`), matching `TickBitmap.sol`.
 * - `"raw-bitmap"` (Algebra 1.9 — Camelot V3, QuickSwap V3): `tickTable(int16)` indexes raw ticks
 *   without dividing by `tickSpacing`, so word edges sit every 256 raw ticks (`tick >> 8`).
 * - `"linked-list"` (Algebra Integral 1.2 — Camelot V4): swaps follow the doubly-linked list of
 *   initialized ticks (`prevTick`/`nextTick`) and NEVER split a step at uninitialized word edges.
 *
 * Pure module: zero external imports so the Redis client quoter can bundle it directly.
 */

export type TickStepMode = "compressed" | "raw-bitmap" | "linked-list";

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
   * The pool's tick spacing. Used for `"compressed"` bitmap word edges and validated positive.
   */
  tickSpacing: number;
  /**
   * How the pool chooses the next step boundary. Defaults to `"compressed"` (Uniswap V3).
   */
  stepMode?: TickStepMode;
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

/** The known tick window ran out with input remaining. NOT a quote. */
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
  partial?: { amountIn: bigint; amountOut: bigint };
}

export type WalkResult = WalkOk | WalkWindowExhausted | WalkUnfillable;

/**
 * The pool's own step boundary:
 * - `"compressed"` / `"raw-bitmap"`: next initialized tick or edge of the current 256-bit bitmap word.
 * - `"linked-list"`: next initialized tick directly, or `MIN_TICK`/`MAX_TICK` when none remains.
 */
function nextStop(
  tick: number,
  tickSpacing: number,
  zeroForOne: boolean,
  initialized: readonly number[],
  stepMode: TickStepMode
): { tick: number; initialized: boolean } {
  if (stepMode === "linked-list") {
    let best: number | null = null;
    if (zeroForOne) {
      for (const t of initialized) {
        if (t <= tick && (best === null || t > best)) best = t;
      }
      return best !== null ? { tick: best, initialized: true } : { tick: MIN_TICK, initialized: false };
    }
    for (const t of initialized) {
      if (t > tick && (best === null || t < best)) best = t;
    }
    return best !== null ? { tick: best, initialized: true } : { tick: MAX_TICK, initialized: false };
  }

  const bitmapSpacing = stepMode === "raw-bitmap" ? 1 : tickSpacing;
  const compressed = Math.floor(tick / bitmapSpacing);

  if (zeroForOne) {
    const wordFloor = (compressed >> 8) << 8;
    const edge = wordFloor * bitmapSpacing;
    let best: number | null = null;
    for (const t of initialized) {
      if (t <= tick && t >= edge && (best === null || t > best)) best = t;
    }
    return best !== null ? { tick: best, initialized: true } : { tick: edge, initialized: false };
  }

  const from = compressed + 1;
  const wordCeil = ((from >> 8) << 8) + 255;
  const edge = wordCeil * bitmapSpacing;
  let best: number | null = null;
  for (const t of initialized) {
    if (t > tick && t <= edge && (best === null || t < best)) best = t;
  }
  return best !== null ? { tick: best, initialized: true } : { tick: edge, initialized: false };
}

export function walkExactInput(p: WalkParams): WalkResult {
  const { zeroForOne, fee, tickSpacing, stepMode = "compressed" } = p;
  if (p.amountIn <= 0n) return { status: "unfillable" };
  if (p.sqrtPriceX96 <= 0n) return { status: "unfillable" };
  if (fee >= 1_000_000) return { status: "unfillable" };
  if (!Number.isInteger(tickSpacing) || tickSpacing <= 0) {
    throw new Error(`walkExactInput: tickSpacing must be a positive integer (got ${tickSpacing})`);
  }

  const net = new Map<number, bigint>();
  for (const t of p.ticks) net.set(t.tick, t.liquidityNet);
  const known = [...net.keys()];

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

  const MAX_STEPS = 100_000;
  let steps = 0;

  while (remaining > 0n) {
    if (++steps > MAX_STEPS) return { status: "window-exhausted", consumedIn: p.amountIn - remaining, indicativeOut: amountOut, ticksInWindow: p.ticks.length };

    if (zeroForOne ? tick < bound : tick >= bound) break;

    const stop = nextStop(tick, tickSpacing, zeroForOne, known, stepMode);
    if (stop.tick < MIN_TICK) stop.tick = MIN_TICK;
    else if (stop.tick > MAX_TICK) stop.tick = MAX_TICK;

    // A step past the known window could cross an initialized tick the caller does not know.
    // For linked-list mode with no initialized tick left in the window, we still allow the swap to
    // finish strictly INSIDE the window (its result is independent of the target price beyond it),
    // and report window-exhausted if input reaches the window edge.
    let clampedToWindow = false;
    if (p.window && (zeroForOne ? stop.tick < p.window.lower : stop.tick > p.window.upper)) {
      if (stepMode === "linked-list" && !stop.initialized && liquidity > 0n) {
        stop.tick = zeroForOne ? p.window.lower : p.window.upper;
        clampedToWindow = true;
      } else {
        break;
      }
    }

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
      // Reached the artificial window edge in linked-list mode: input was not exhausted inside the window.
      if (clampedToWindow) {
        if (atLimit && remaining > 0n) return { status: "unfillable", partial: { amountIn: p.amountIn - remaining, amountOut } };
        break;
      }
    } else {
      sqrtPriceX96 = target;
    }

    if (atLimit && remaining > 0n) return { status: "unfillable", partial: { amountIn: p.amountIn - remaining, amountOut } };

    if (stop.initialized) {
      liquidity += zeroForOne ? -net.get(stop.tick)! : net.get(stop.tick)!;
      if (liquidity < 0n) liquidity = 0n;
      crossed++;
    }
    tick = zeroForOne ? stop.tick - 1 : stop.tick;
  }

  if (remaining > 0n) {
    if (liquidity <= 0n) return { status: "unfillable", partial: { amountIn: p.amountIn - remaining, amountOut } };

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
