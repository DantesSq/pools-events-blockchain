import { computeSwapStep, effectiveSwapFee, MAX_SWAP_FEE } from "./swap-math";
import { getSqrtRatioAtTick, MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_TICK } from "./tick-math";

/** An initialized tick with its net liquidity delta — the walker's unit. */
export interface V4TickLiquidity {
  tick: number;
  /** signed: negative when crossing the tick left-to-right removes liquidity */
  liquidityNet: bigint;
}

/**
 * Exact swap simulation across tick boundaries — v4-core `Pool.swap`'s loop, offline.
 *
 * The LOOP is v3's: v4-core kept `TickBitmap.nextInitializedTickWithinOneWord` verbatim (256
 * compressed ticks per word, word edges are step boundaries even when uninitialized, crossing
 * applies `liquidityNet` signed by direction, `tick = stop − 1` going down). What is v4 is the
 * FEE: derived per direction from the packed protocolFee + lpFee via `effectiveSwapFee` —
 * never taken from a single `fee` field — and `computeSwapStep`'s flipped sign convention,
 * which this walker owns (callers pass a positive `amountIn`; the negation happens here, once).
 *
 * EXACT-INPUT ONLY, architecturally, like the v3 walker: the market-data plane prices "what
 * does selling X get me", and an exact-output entry point would be dead code with money-shaped
 * bugs. `computeSwapStep` supports exact-output because the QUOTER CERTIFICATION exercises the
 * step math both ways — the walker does not expose it.
 *
 * The certification oracle is the deployed V4Quoter (tracker/v4/__tests__/v4-conformance.live.test.ts),
 * to the wei, both directions. The offline suite additionally pins parity with the
 * v3 walker at protocolFee == 0, which inherits v3's QuoterV2 certification transitively.
 *
 * A result is only a quote when `status === "ok"` — `window-exhausted` carries no usable
 * output figure (unbounded in BOTH directions; see the v3 walker's measured 3x counterexample).
 */

export interface V4WalkParams {
  sqrtPriceX96: bigint;
  tick: number;
  /** in-range liquidity at `tick` */
  liquidity: bigint;
  /** RAW packed protocol fee from slot0 — bits 0-11 zeroForOne, bits 12-23 oneForZero */
  protocolFee: number;
  /** RAW LP fee in pips from slot0 */
  lpFee: number;
  /** initialized ticks in any order; filtered and sorted here */
  ticks: readonly V4TickLiquidity[];
  /** from the PoolKey — word geometry depends on it, see `nextStop` */
  tickSpacing: number;
  /** true = selling currency0 for currency1, which pushes price DOWN */
  zeroForOne: boolean;
  /** exact input amount, in raw base units — positive; the v4 negation is internal */
  amountIn: bigint;
  /**
   * The ticks the caller knows, both bounds inclusive: every initialized tick inside is in `ticks`,
   * so the walk may cross empty space up to them. Without it, the outermost tick given ends what is
   * known.
   */
  window?: { lower: number; upper: number };
}

/** A complete simulation: every wei of input was priced against known liquidity. */
export interface V4WalkOk {
  status: "ok";
  amountIn: bigint;
  amountOut: bigint;
  /** fee paid, in the INPUT token — protocol + LP portions combined, as the pool charges it */
  feeAmount: bigint;
  /** the effective pips this direction paid — audit value, derived not stored */
  swapFeePips: number;
  sqrtPriceX96After: bigint;
  tickAfter: number;
  initializedTicksCrossed: number;
}

/** The known tick window ran out with input remaining. NOT a quote — see the v3 walker. */
export interface V4WalkWindowExhausted {
  status: "window-exhausted";
  consumedIn: bigint;
  /** DIAGNOSTIC ONLY — unbounded in both directions. Never quote from this. */
  indicativeOut: bigint;
  ticksInWindow: number;
}

/** The size cannot be filled at all: liquidity is exhausted with input remaining. */
export interface V4WalkUnfillable {
  status: "unfillable";
  /** when liquidity ran out part-way: what the pool swapped before stopping (see the v3 walker). NOT a quote. */
  partial?: { amountIn: bigint; amountOut: bigint };
}

export type V4WalkResult = V4WalkOk | V4WalkWindowExhausted | V4WalkUnfillable;

/**
 * The pool's own step boundary — `TickBitmap.nextInitializedTickWithinOneWord`, identical in
 * v4-core and v3. The pool stops at a word edge EVEN WHEN NO TICK THERE IS INITIALIZED, and
 * because every step rounds independently, splitting one span into two changes the result by
 * a wei. Same measured example as the v3 walker: skipping the uninitialized edge at -64000
 * made every quote crossing it one wei generous.
 */
function nextStop(
  tick: number,
  tickSpacing: number,
  zeroForOne: boolean,
  initialized: readonly number[]
): { tick: number; initialized: boolean } {
  const compressed = Math.floor(tick / tickSpacing);

  if (zeroForOne) {
    const wordFloor = (compressed >> 8) << 8;
    const edge = wordFloor * tickSpacing;
    let best: number | null = null;
    for (const t of initialized) {
      if (t <= tick && t >= edge && (best === null || t > best)) best = t;
    }
    return best !== null ? { tick: best, initialized: true } : { tick: edge, initialized: false };
  }

  const from = compressed + 1;
  const wordCeil = ((from >> 8) << 8) + 255;
  const edge = wordCeil * tickSpacing;
  let best: number | null = null;
  for (const t of initialized) {
    if (t > tick && t <= edge && (best === null || t < best)) best = t;
  }
  return best !== null ? { tick: best, initialized: true } : { tick: edge, initialized: false };
}

export function walkExactInput(p: V4WalkParams): V4WalkResult {
  const { zeroForOne, tickSpacing } = p;
  if (p.amountIn <= 0n) return { status: "unfillable" };
  if (p.sqrtPriceX96 <= 0n) return { status: "unfillable" };
  if (!Number.isInteger(tickSpacing) || tickSpacing <= 0) {
    throw new Error(`walkExactInput: tickSpacing must be a positive integer (got ${tickSpacing})`);
  }

  // The fee this DIRECTION pays, composed once for the whole walk — the pool derives it once
  // at the top of swap() too (slot0 is read once; a hook could not change it mid-swap even in
  // principle, and hooked pools never reach this plane).
  const fee = effectiveSwapFee(p.protocolFee, p.lpFee, zeroForOne);
  if (fee >= MAX_SWAP_FEE) {
    // A 100% fee consumes every wei as fee and outputs nothing: unfillable in substance.
    return { status: "unfillable" };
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
      // v4 sign convention: negative remaining = exact-in. The walker holds it unsigned.
      const step = computeSwapStep(sqrtPriceX96, target, liquidity, -remaining, fee);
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
          swapFeePips: fee,
          sqrtPriceX96After: sqrtPriceX96,
          tickAfter: tick,
          initializedTicksCrossed: crossed,
        };
      }
    } else {
      sqrtPriceX96 = target;
    }
    // Reached the end of the price range with input left: the pool stops here, partially filled.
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
    const step = computeSwapStep(sqrtPriceX96, edge, liquidity, -remaining, fee);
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
    swapFeePips: fee,
    sqrtPriceX96After: sqrtPriceX96,
    tickAfter: tick,
    initializedTicksCrossed: crossed,
  };
}
