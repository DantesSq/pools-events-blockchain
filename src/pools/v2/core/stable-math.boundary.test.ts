import { describe, expect, it } from "bun:test";
import { SolidlyUnquotableError, solidlyGetAmountOut } from "./stable-math";

/**
 * The reverting boundary, pinned.
 *
 * Captured from the live Aerodrome WETH/USDC stable pool at BASE block 49627266 — a real state, not
 * a constructed one. At that block the pool REVERTS on a 1e12 wei input and prices 2e12 fine.
 *
 * Why it must be pinned offline: the threshold moves with reserves, so most of the time the live
 * conformance suite never reaches it. Without this fixture the "router refused, so we must refuse
 * too" branch is dead code, and the divergence it guards is invisible — which is exactly what
 * happened. The bug was reported, could not be reproduced hours later because the pool had traded
 * into a non-reverting state, and was wrongly dismissed as a measurement artifact.
 *
 * THE MECHANISM. `_get_y`'s `dy == 0` branch calls `_k(x0, y + 1)` with arguments already scaled to
 * 1e18, and `_k` scales them AGAIN by `1e18 / decimals`. Against 6-decimal USDC that multiplies y by
 * 1e12 before the fourth-power term, overflowing uint256 by 142,198,330x. Solidity panics; BigInt
 * does not, so before the `u256` guards we returned a confident 1905 for a trade that cannot execute.
 */

const AT_BLOCK_49627266 = {
  tokenInIsToken0: true, // WETH is token0
  reserve0: 3063126405191519193n,
  reserve1: 17517393634n,
  decimals0: 18,
  decimals1: 6,
  stable: true,
  feeBps: 5,
} as const;

describe("Aerodrome stable pool — the reverting boundary at BASE block 49627266", () => {
  it("REFUSES 1e12, exactly as the chain does — must not return 1905", () => {
    expect(() => solidlyGetAmountOut({ ...AT_BLOCK_49627266, amountIn: 10n ** 12n })).toThrow(
      SolidlyUnquotableError
    );
  });

  it("names the reason as an overflow, not a generic failure", () => {
    try {
      solidlyGetAmountOut({ ...AT_BLOCK_49627266, amountIn: 10n ** 12n });
      throw new Error("expected a throw");
    } catch (e) {
      expect(e).toBeInstanceOf(SolidlyUnquotableError);
      expect((e as SolidlyUnquotableError).reason).toBe("overflow");
    }
  });

  it("prices the first successful size above the threshold EXACTLY", () => {
    // The chain returned 3810 for 2e12 at this block. Refusing below the boundary must not cost
    // accuracy above it.
    expect(solidlyGetAmountOut({ ...AT_BLOCK_49627266, amountIn: 2n * 10n ** 12n })).toBe(3810n);
  });

  it("refuses everything below the boundary and prices everything above", () => {
    const refuses = (a: bigint) => {
      try { solidlyGetAmountOut({ ...AT_BLOCK_49627266, amountIn: a }); return false; }
      catch { return true; }
    };
    // Below: the overflow is reached. Above: normal pricing.
    expect(refuses(10n ** 12n)).toBe(true);
    expect(refuses(2n * 10n ** 12n)).toBe(false);
    expect(refuses(10n ** 15n)).toBe(false);
  });

  it("a healthy state of the same pool still prices tiny inputs", () => {
    // Block 49634701 — same pool, reserves barely different, no overflow. Proves the guard is
    // state-dependent rather than a blanket refusal of small sizes.
    const healthy = { ...AT_BLOCK_49627266, reserve0: 3069292654716476046n, reserve1: 17505654895n };
    expect(solidlyGetAmountOut({ ...healthy, amountIn: 10n ** 12n })).toBe(1900n);
  });
});
