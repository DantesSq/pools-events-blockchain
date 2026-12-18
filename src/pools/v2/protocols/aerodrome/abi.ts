import { parseAbi, parseAbiItem } from "viem";

/**
 * The pool's swap fee in bips, as the pool itself asks for it on every swap. Measured 2026-12-18:
 * 5, 30, 100 and 200 on 12 pools. A pool with no custom fee gets the factory's default for its
 * curve, which `setFee` changes with no log (the factory's code holds no topic for it), so the fee
 * cannot be followed by logs and is read.
 */
export const AERODROME_FACTORY_ABI = parseAbi(["function getFee(address pool, bool _stable) view returns (uint256)"]);

/**
 * Aerodrome's events: the `solidly` flavour, which shares no topic0 with `../univ2-abi.ts`. A
 * filter built from the UniV2 declarations returns nothing for these pools, and no error.
 *
 * Each was decoded from real logs on BASE on 2026-12-18 (pinned block 72,035,617): 23 `Sync` and
 * 23 `Swap` of the two WETH/USDC pools over 1,000 blocks, the last `Sync` equal to `getReserves`
 * at its block, and one `PoolCreated` (block 71,649,651) equal to the CREATE2 derivation.
 */

/**
 * The factory's creation event. `stable` is INDEXED, and it picks the curve and the address.
 *
 * The trailing count is unnamed in the contract. It is named here because viem gives named `args`
 * only when every input has a name: with it unnamed the log decodes and `args.token0` is undefined.
 * Like `PairCreated`'s, it is the new pool's 1-based index: 30,120 in the log read, with
 * `allPoolsLength()` at 30,126 six pools later.
 */
export const AERODROME_POOL_CREATED_EVENT = parseAbiItem(
  "event PoolCreated(address indexed token0, address indexed token1, bool indexed stable, address pool, uint256 poolCount)"
);

/** UniV2's six values in another order: `to` is second and indexed. */
export const AERODROME_SWAP_EVENT = parseAbiItem(
  "event Swap(address indexed sender, address indexed to, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out)"
);

/** Reserves are `uint256`, not UniV2's `uint112`: the same two words of data under another topic0. */
export const AERODROME_SYNC_EVENT = parseAbiItem("event Sync(uint256 reserve0, uint256 reserve1)");
