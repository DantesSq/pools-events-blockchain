/**
 * Algebra Integral 1.2 `pluginConfig` bitmask (`Plugins.sol`).
 *
 * Unlike Uniswap V4 hooks (which can return arbitrary `BeforeSwapDelta` rewriting token amounts),
 * Algebra Integral 1.2 `beforeSwap` can only return `(bytes4 selector, uint24 overrideFee, uint24 pluginFee)`
 * (or revert). Every active Camelot V4 pool uses `pluginConfig = 215` (`0xd7`):
 * `DYNAMIC_FEE | AFTER_INIT | BEFORE_FLASH | BEFORE_POSITION_MODIFY | AFTER_SWAP | BEFORE_SWAP`.
 */
export const PLUGIN_BEFORE_SWAP_FLAG = 1 << 0;
export const PLUGIN_AFTER_SWAP_FLAG = 1 << 1;
export const PLUGIN_BEFORE_POSITION_MODIFY_FLAG = 1 << 2;
export const PLUGIN_AFTER_POSITION_MODIFY_FLAG = 1 << 3;
export const PLUGIN_BEFORE_FLASH_FLAG = 1 << 4;
export const PLUGIN_AFTER_FLASH_FLAG = 1 << 5;
export const PLUGIN_AFTER_INIT_FLAG = 1 << 6;
export const PLUGIN_DYNAMIC_FEE_FLAG = 1 << 7;

export const ALL_INTEGRAL_PLUGIN_FLAGS = 0xff;

/**
 * Integral 1.2 defines all 8 bits of `uint8 pluginConfig`; none of them modify swap deltas.
 * Fail closed if a value outside uint8 ever arrives.
 */
export function isSupportedIntegralPluginConfig(config: number): boolean {
  return Number.isInteger(config) && config >= 0 && config <= ALL_INTEGRAL_PLUGIN_FLAGS;
}

export function hasPluginBeforeSwap(config: number): boolean {
  return (config & PLUGIN_BEFORE_SWAP_FLAG) !== 0;
}

export function hasPluginDynamicFee(config: number): boolean {
  return (config & PLUGIN_DYNAMIC_FEE_FLAG) !== 0;
}
