import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * Agni on Mantle. PancakeSwap v3's shapes (a separate pool deployer, a uint32 `feeProtocol`,
 * Pancake's `Swap`) with an init code hash of its own.
 *
 * The factory and the deployer are the research's (`quiet-chains-research/`); the periphery
 * addresses and the hash came from no page read here and stand on the checks below alone.
 *
 * VERIFIED 2026-12-25 against mantle-rpc.publicnode.com and rpc.mantle.xyz, at blocks 105,047,828
 * to 105,048,047:
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 2500→50, 10000→200, Pancake's table, and no
 *    other among 29,799 fees asked: every fee up to 20,000, then every multiple of 100 below
 *    1,000,000;
 *  - `factory.poolDeployer()` is `deployer` and `deployer.factoryAddress()` the factory. Offline
 *    CREATE2 from `deployer` with the hash equals `getPool` for WMNT/WETH at the four tiers and
 *    mETH/WETH at three, e.g. WMNT/WETH 500 = 0x54169896d28dec0FFABE3B16f90f71323774949f, and
 *    derives all 32 Agni pools that logged in 20,000 blocks from their own `token0`, `token1`
 *    and `fee`. Neither Pancake's hash nor Uniswap's derives any of the first seven;
 *  - the hash is a constant in the code of the router, the quoter and the position manager, and
 *    each answers `factory()` with this factory, `deployer()` with `deployer` and `WMNT()` with
 *    0x78c1b0C915c4FAA5FffA6CAbf0219DA63d7f4cb8. `WETH9()` REVERTS on all three;
 *  - the router is the original SwapRouter: its code holds the selectors of the 8-field
 *    `exactInputSingle` and of `multicall(bytes[])`, and not SwapRouter02's;
 *  - `slot0` is seven words ending in a uint32 `feeProtocol` (222,825,800 = 34% per side on
 *    WMNT/WETH 500) and `unlocked`;
 *  - `Swap`: the 5 logs of WMNT/WETH 500 in 10,000 blocks carry Pancake's topic0, and the last
 *    (block 105,043,039) equals the pool's `slot0` and `liquidity()` at its block;
 *  - `Mint`: the newest of USDT0/WMNT 2500 (block 104,963,098) raised `ticks(tickLower).liquidityNet`
 *    by exactly its `amount`;
 *  - deploy block: a binary search over `getCode` on rpc.mantle.xyz. Mined 2023-07-24, before
 *    Mantle's move to the OP Stack: tenderly and publicnode serve no state that old.
 */
export const AGNI_V3_MANTLE: V3Deployment = {
  chain: "MANTLE",
  factory: "0x25780dc8Fc3cfBD75F33bFDAB65e969b603b2035",
  deployer: "0xe9827B4EBeB9AE41FC57efDdDd79EDddC2EA4d03",
  initCodeHash: "0xaf9bd540c3449b723624376f906d8d3a0e6441ff18b847f05f4f85789ab64d9a",
  positionManager: "0x218bf598D1453383e2F4AA7b14fFB9BfB102D637",
  quoter: "0xc4aaDc921E1cdb66c5300Bc158a313292923C0cb",
  router: "0x319B69888b0d11cEC22caA5034e25FfFBDc88421",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 110_692n,
};
