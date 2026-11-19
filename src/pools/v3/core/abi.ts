import { parseAbi } from "viem";

/**
 * The v3 interface EVERY fork agrees on.
 *
 * THE TRICK, and why one ABI serves Uniswap, PancakeSwap, SushiSwap and Slipstream alike:
 * `slot0()` returndata diverges after the first few fields — UniV3 packs observation and
 * fee-protocol fields, Pancake widens feeProtocol to uint32, Slipstream drops one — but the leading
 * fields are universal, and viem decodes the HEAD of the returndata and ignores the tail. So
 * declaring only the leading fields you actually need keeps a single declaration decode-compatible
 * with every fork.
 *
 * That is not a hack, it is the ABI decoding rule. It does mean you must not add a field here
 * speculatively: the moment a declaration reaches into the divergent tail it becomes fork-specific
 * and belongs in `../protocols/<name>/abi.ts` instead. `feeProtocol` is the canonical example — its
 * WIDTH and its ENCODING both differ, so it is declared per protocol and never here.
 *
 * Everything below is read-only. Write ABIs (NPM mutations, router, quoter) are protocol-specific by
 * nature and live with their protocol. ERC20 is not redeclared at all — viem ships `erc20Abi`.
 */

/** Pool reads. The `slot0` head stops at `observationCardinality` — still universal across forks. */
export const V3_POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality)",
  "function liquidity() view returns (uint128)",
  "function fee() view returns (uint24)",
  "function tickSpacing() view returns (int24)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function feeGrowthGlobal0X128() view returns (uint256)",
  "function feeGrowthGlobal1X128() view returns (uint256)",
  "function ticks(int24) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128)",
  "function tickBitmap(int16) view returns (uint256)",
]);

/**
 * Factory reads.
 *
 * `feeAmountTickSpacing` is the reason a protocol's tier→spacing table can be VERIFIED rather than
 * trusted: the factory answers it directly, and a tier that was never enabled returns 0. Measured on
 * both Uniswap deployments — 100→1, 500→10, 3000→60, 10000→200, with 2500 returning 0 because the
 * 0.25% tier is PancakeSwap-only.
 */
export const V3_FACTORY_ABI = parseAbi([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)",
  "function feeAmountTickSpacing(uint24 fee) view returns (int24)",
]);

/**
 * The same lookup on a fork whose pools are keyed by tick spacing (Aerodrome Slipstream).
 *
 * NOT interchangeable with the one above, and this is a case where the ABI head-decoding trick does
 * NOT save you: the argument type is part of the signature, so `getPool(address,address,int24)` is
 * selector 0x28af8d0b against 0x1698ee82 for the uint24 form. Calling the wrong one REVERTS — which
 * is at least loud. Pick with `factoryGetPoolAbi`.
 */
export const V3_FACTORY_ABI_INT24_KEY = parseAbi([
  "function getPool(address tokenA, address tokenB, int24 tickSpacing) view returns (address pool)",
]);

/** The `getPool` ABI whose signature matches this fork's key type. */
export function factoryGetPoolAbi(poolKeyKind: "fee" | "tickSpacing") {
  return poolKeyKind === "fee" ? V3_FACTORY_ABI : V3_FACTORY_ABI_INT24_KEY;
}

/**
 * The NonfungiblePositionManager's READ side, which is identical across forks — Pancake's NPM is a
 * verbatim fork here. Only the write side (multicall shape, deadline placement) diverges.
 */
export const V3_NPM_READ_ABI = parseAbi([
  "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)",
  "function ownerOf(uint256 tokenId) view returns (address)",
]);

/** `collect` reads uint128 max as "everything owed", not as an arbitrary large number. */
export const MAX_UINT128 = (1n << 128n) - 1n;

/** Unbounded ERC20 approval. See writer/README.md for the risk that buys. */
export const MAX_UINT256 = (1n << 256n) - 1n;
