import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * Kayen v3 on CHZ (Chiliz Chain). Uniswap v3's shapes with an init code hash of its own: Uniswap's
 * hash derives none of its pools.
 *
 * FanX's v3 factory 0xfc1924E20d64AD4daA3A4947b4bAE6cDE77d2dBC, which older notes list, has no code.
 *
 * VERIFIED 2026-12-25 against chiliz.publicnode.com, at blocks 40,484,075 to 40,484,110:
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 3000→60, 10000→200, Uniswap's table, and no
 *    other among 29,799 fees asked: every fee up to 20,000, then every multiple of 100 below
 *    1,000,000. `poolDeployer()` reverts, so the factory deploys its pools itself;
 *  - the hash is a constant in the code of the quoter, the position manager and the router alike,
 *    and offline CREATE2 with it equals `getPool` for PSG/wCHZ and BAR/wCHZ at 3000, e.g. PSG/wCHZ =
 *    0xeCC0E03054429fF0B06aFE2137109cEaC3b0D525;
 *  - position manager, quoter and router all answer `factory()` with this factory and `WETH9()`
 *    with wCHZ 0x677F7e16C7Dd57be1D4C8aD1244883214953DC47;
 *  - the router takes SwapRouter02's calls: its code holds the selectors of the 7-field
 *    `exactInputSingle` and of `multicall(uint256, bytes[])`, and not the 8-field one's;
 *  - `slot0` of four pools is seven words ending in a uint8 `feeProtocol` (102 on the two pools
 *    with liquidity: a sixth per side) and `unlocked`, and each pool's own `fee()`, `tickSpacing()`
 *    and `factory()` agree;
 *  - `Swap`: all 42 logs of those two pools in 10,000 blocks carry Uniswap's topic0, and the last
 *    of each (blocks 40,483,537 and 40,483,132) equals the pool's `slot0` and `liquidity()` at its
 *    block (rpc.ankr.com/chiliz, as publicnode serves no state at a past block). No `Mint` or
 *    `Burn` fell in the window;
 *  - deploy block: `find-deploy-blocks.ts CHZ`, a binary search over `getCode` (rpc.chiliz.com).
 *
 * No `PoolCreated` fell in the last 50,000 blocks, so the creation event stands on discovery's own
 * check: every log it reads must derive its pool by CREATE2.
 */
export const KAYEN_V3_CHZ: V3Deployment = {
  chain: "CHZ",
  factory: "0x4bC8BDF50843Cc503E196Be4A9560134d358bb3C",
  initCodeHash: "0xcb96d536c98123b475b91f2f81bd6d5877fb48561b42d7892f4725df4c8cce7e",
  positionManager: "0xCEa3E4Af2617d922E86F6A9cc5b2Fa0A28543429",
  quoter: "0xf8eCC1068F2aDe4EF3F731Bf744f61F1D87c086c",
  router: "0xc6e788d3aEBA4C6275aBC85CD86d5340184F9782",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 32_422_506n,
};
