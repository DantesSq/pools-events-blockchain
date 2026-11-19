import { parseAbi } from "viem";
import { CPMM_POOL_ABI } from "@/pools/v2/float/cpmm-abi";

/**
 * The v2 interface EVERY fork agrees on.
 *
 * THE TRICK, already worked out in `connectors/dex/cpmm/cpmm-abi.ts` and reused verbatim here rather
 * than rediscovered: `getReserves()` returns `(uint112,uint112,uint32)` on UniV2 and
 * `(uint256,uint256,uint256)` on Solidly, but every static type occupies one 32-byte word, so a
 * single declaration reading three `uint256`s decodes both correctly. That is the ABI encoding rule,
 * not a hack — the same reasoning that lets v3 declare only the head of `slot0()`.
 *
 * The corollary is the same rule too: nothing fork-specific goes in this file. `swapFee()`,
 * `getFee()`, the `Swap`/`Sync` events and every router ABI diverge and live in
 * `../protocols/<name>/abi.ts`.
 *
 * ERC20 is not redeclared at all — viem ships `erc20Abi`, and an LP token IS an ERC20, so
 * `totalSupply`/`balanceOf`/`decimals`/`symbol` all come from there.
 */

/**
 * Pair reads.
 *
 * `CPMM_POOL_ABI` contributes `getReserves`/`token0`/`token1`/`stable`; `kLast` is added here
 * because the LP-share math needs to know whether the protocol fee-on-mint is active — see
 * `cpmm-math.ts`. `stable()` reverts on a UniV2 pair, which is exactly how the prober distinguishes
 * the two families, so it must be called with failure allowed.
 */
export const V2_PAIR_ABI = [
  ...CPMM_POOL_ABI,
  ...parseAbi([
    "function kLast() view returns (uint256)",
    "function factory() view returns (address)",
    "function MINIMUM_LIQUIDITY() view returns (uint256)",
  ]),
] as const;

/**
 * Factory reads.
 *
 * `getPair` is the UniV2 spelling; Solidly forks call it `getPool(address,address,bool)` and it is
 * declared with its protocol, because the extra `bool` makes the two signatures incompatible rather
 * than merely differently named.
 *
 * `feeTo` is here because it decides whether `totalSupply` grows on every mint: with a fee recipient
 * set, `_mintFee` dilutes LPs by 1/6 of the growth in √k. Assuming it is off overstates an LP share.
 */
export const V2_FACTORY_ABI = parseAbi([
  "function getPair(address tokenA, address tokenB) view returns (address pair)",
  "function allPairsLength() view returns (uint256)",
  "function feeTo() view returns (address)",
]);

/**
 * The three init-code-hash getters seen in the wild, declared together so `resolve/` can ask a
 * factory for its OWN hash instead of trusting a constant.
 *
 * Pancake and ApeSwap expose `INIT_CODE_PAIR_HASH()`, Biswap `INIT_CODE_HASH()`, SushiSwap
 * `pairCodeHash()`. Uniswap v2's factory exposes none, which is why its hash can only be validated
 * by the CREATE2 round-trip. All calls must be made with failure allowed — most factories implement
 * at most one.
 */
export const V2_INIT_CODE_HASH_ABI = parseAbi([
  "function INIT_CODE_PAIR_HASH() view returns (bytes32)",
  "function INIT_CODE_HASH() view returns (bytes32)",
  "function pairCodeHash() view returns (bytes32)",
]);

/** Unbounded ERC20 approval. See writer/README.md for the risk that buys. */
export const MAX_UINT256 = (1n << 256n) - 1n;

/**
 * Permanently locked on the first mint so `totalSupply` can never return to zero.
 *
 * It matters to the math, not just to trivia: the first LP receives `√(a0·a1) − 1000`, not `√(a0·a1)`.
 * Ignoring it overstates the first deposit's share and, for a pair seeded with dust, can compute a
 * negative liquidity.
 */
export const MINIMUM_LIQUIDITY = 1000n;

/** Fee denominator every v2 fork in this registry uses. 10000 = 100%, so 30 is 0.30%. */
export const FEE_DENOMINATOR = 10_000n;
