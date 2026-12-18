import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * PancakeSwap v3 on BASE. ETH's addresses and init code hash, except the router.
 *
 * VERIFIED 2026-12-17 against mainnet.base.org, head 71,632,128:
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 2500→50, 10000→200, 3000→0;
 *  - `factory.poolDeployer()` is `deployer` and `deployer.factoryAddress()` the factory; offline
 *    CREATE2 from `deployer` equals `getPool` for the 12 pools that exist of WETH/USDC, WETH/cbBTC
 *    and USDC/cbBTC at the four tiers;
 *  - position manager, quoter and router all answer `factory()` with this factory and `WETH9()`
 *    with WETH;
 *  - deploy block: the first block with code, by binary search over `getCode`.
 *
 * AGAIN 2026-12-18, head 72,017,651:
 *  - no tier but those four among 29,799 fees asked: every fee up to 20,000, then every multiple
 *    of 100 below 1,000,000;
 *  - the router takes SwapRouter02's calls: the 7-field `exactInputSingle` and
 *    `multicall(uint256, bytes[])` run in a simulation, the 8-field one finds no function, and the
 *    code holds the selectors accordingly;
 *  - `slot0` of the four WETH/USDC pools ends in the uint32 `feeProtocol`, 78,644,400 = 12% per
 *    side, and each pool's own `fee()`, `tickSpacing()` and `factory()` agree;
 *  - `Swap`: all 206 swaps of those pools in blocks 72,015,692–72,017,691 carry Pancake's topic0,
 *    none Uniswap's, and decoded with the 9-field event; the last one of pool 0x72AB388E…2D38 in
 *    block 72,017,684 equals that pool's `slot0` and `liquidity()` at the block. The one `Burn`
 *    decoded with Uniswap's event; no `Mint` fell in the window;
 *  - `PoolCreated`: none in the last 30,000 blocks, so the factory's first (block 2,916,988) was
 *    read: Uniswap's event decodes it, and offline CREATE2 equals its pool;
 *  - code at the deploy block and none one block earlier (`deploy-blocks.live.test.ts`).
 */
export const PANCAKESWAP_V3_BASE: V3Deployment = {
  chain: "BASE",
  factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865",
  deployer: "0x41ff9AA7e16B8B1a8a8dc4f0eFacd93D02d071c9",
  initCodeHash: "0x6ce8eb472fa82df5469c6ab6d485f17c3ad13c8cd7af59b3d4a8026c5ce0f7e2",
  positionManager: "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364",
  quoter: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
  router: "0x678Aa4bF4E210cf2166753e054d5b7c31cc7fa86",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 2_912_007n,
};
