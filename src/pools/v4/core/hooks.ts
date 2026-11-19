import type { Address } from "viem";
import { DYNAMIC_FEE_FLAG } from "./abi";

/**
 * Hook classification — "can this pool's swaps be simulated locally from pool state alone?"
 *
 * A v4 hook's permissions are not stored anywhere: they ARE the low 14 bits of the hook's address
 * (`Hooks.sol` mines the address to match), so classification needs no RPC and no ABI — only the
 * PoolKey. Pure, per the `core/` rule.
 *
 *   class 0  swap math untouched        → trackable and quotable
 *   class 1  swap observer              → before/afterSwap run, but cannot change amounts
 *   class 2  dynamic fee                → the hook sets the LP fee per swap
 *   class 3  swap returns a delta       → the hook rewrites amounts; local simulation is INVALID
 *
 * THE MOST RESTRICTIVE CLASS WINS, no exceptions: a dynamic-fee pool whose hook also returns a
 * delta is class 3, not 2. Nothing is lost by that — the registry stores the raw `hookFlags` and
 * `isDynamicFee` alongside the class, and the class is derived from them, never the reverse.
 *
 * Only the four SWAP-path bits matter here. Hooks on initialize / add / remove liquidity leave
 * the swap step untouched and every liquidity change still emits `ModifyLiquidity`, so such pools
 * are class 0 and tracked.
 */

/** `Hooks.ALL_HOOK_MASK` — the 14 permission bits at the bottom of the address */
export const HOOK_FLAGS_MASK = 0x3fff;

export const BEFORE_SWAP_FLAG = 1 << 7;
export const AFTER_SWAP_FLAG = 1 << 6;
export const BEFORE_SWAP_RETURNS_DELTA_FLAG = 1 << 3;
export const AFTER_SWAP_RETURNS_DELTA_FLAG = 1 << 2;

export type HookClass = 0 | 1 | 2 | 3;

/** `uint160(hooks) & 0x3FFF`. Zero for the zero address, i.e. a hookless pool. */
export function hookFlags(hooks: Address): number {
  return Number(BigInt(hooks) & BigInt(HOOK_FLAGS_MASK));
}

/**
 * EXACTLY `0x800000`, as `LPFeeLibrary.isDynamicFee` tests it — not "bit 23 set". Any other value
 * above the 1e6 pip ceiling cannot be initialized at all, so there is nothing else to recognise.
 */
export function isDynamicFee(fee: number): boolean {
  return fee === DYNAMIC_FEE_FLAG;
}

export function classifyHooks(flags: number, dynamicFee: boolean): HookClass {
  if (flags & (BEFORE_SWAP_RETURNS_DELTA_FLAG | AFTER_SWAP_RETURNS_DELTA_FLAG)) return 3;
  if (dynamicFee) return 2;
  if (flags & (BEFORE_SWAP_FLAG | AFTER_SWAP_FLAG)) return 1;
  return 0;
}
