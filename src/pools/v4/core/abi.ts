/**
 * Universal V4 read ABIs — no addresses, no RPC, no protocol names (`core/` rule).
 *
 * Everything here is keyed by `bytes32 poolId` (or `bytes25` for the posm), never by a pool
 * address — there is no pool contract to call. The same head-decode doctrine as v2/v3 applies
 * in principle, but v4's read surface is a purpose-built lens (StateView), so these
 * declarations ARE the full return shapes, not head-prefixes of divergent tails.
 *
 * The PoolManager entries are EVENTS only: this plane never calls the manager (its state is
 * exposed through StateView via extsload), but the journal lane and the PoolKey-recovery gate
 * both read its logs, and topic0s must come from declarations, not hand-pasted hashes.
 */

/** The canonical v4 read lens — wraps one PoolManager's extsload layout. */
export const STATE_VIEW_ABI = [
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
  "function getTickBitmap(bytes32 poolId, int16 wordPos) view returns (uint256)",
  "function getTickLiquidity(bytes32 poolId, int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet)",
] as const;

/**
 * Periphery position manager. `poolKeys` takes the poolId's FIRST 25 BYTES and returns the full
 * key — but only for pools that have been minted through this posm at least once; anything else
 * returns zeros, and zeros here mean "unknown", never "native-currency pool with zero fee".
 */
export const POSITION_MANAGER_ABI = [
  "function poolKeys(bytes25 poolId) view returns (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)",
] as const;

/**
 * PoolManager events. `Initialize` is the authoritative PoolKey source — every pool emits it
 * exactly once, from the manager, with topic1 = poolId — which is what makes key recovery
 * possible for pools the posm has never seen. `ModifyLiquidity` is the tick-mutation topic;
 * `Swap` is the activity topic. Topic0s derive from these declarations via viem, and the
 * journal capability may use them ONLY after `v4-mutation-verify` passes per deployment.
 *
 * `ProtocolFeeUpdated` changes slot0's packed `protocolFee` with no swap and no liquidity change,
 * so a log-driven tracker that ignores it keeps simulating at the old fee until the next resnapshot.
 * `Donate` is deliberately NOT declared: it moves fee growth only, which no swap-pricing path reads.
 */
export const POOL_MANAGER_EVENTS = [
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
  "event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)",
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
  "event ProtocolFeeUpdated(bytes32 indexed id, uint24 protocolFee)",
] as const;

/**
 * The V4Quoter lens — the certification oracle. Both functions are state-mutating in the ABI
 * (they run the real swap against the manager and revert internally to unwind), so they are
 * exercised via `eth_call` simulation, never sent.
 */
export const V4_QUOTER_ABI = [
  // ONE wrapped params struct — flattening it changes the selector and every call reverts.
  "function quoteExactInputSingle(((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) returns (uint256 amountOut, uint256 gasEstimate)",
  "function quoteExactOutputSingle(((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) returns (uint256 amountIn, uint256 gasEstimate)",
] as const;

/** The native currency sentinel — sorts first in every key; aliased to wrapped only in metadata. */
export const NATIVE_CURRENCY = "0x0000000000000000000000000000000000000000" as const;

/** The dynamic-fee sentinel in `PoolKey.fee` — requires a hook, so it can never be exact here. */
export const DYNAMIC_FEE_FLAG = 0x800000;
