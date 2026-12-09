import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * PancakeSwap v3 on Ethereum. Same addresses and init code hash as on BSC.
 *
 * VERIFIED 2026-12-09 at block 26,594,849 (blastapi and drpc):
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 2500→50, 10000→200, 3000→0;
 *  - pools are CREATE2'd by the PoolDeployer, not the factory: `factory.poolDeployer()` is `deployer`
 *    and `deployer.factoryAddress()` the factory; offline CREATE2 from `deployer` equals `getPool` for
 *    10 pools (WETH/USDC at all four tiers, WETH/USDT 100/500/2500, WBTC/WETH 500/2500, USDC/USDT 100),
 *    e.g. WETH/USDC 100 = 0x1445F32D1A74872bA41f3D8cF4022E9996120b31;
 *  - position manager, quoter and router all answer `factory()` with this factory, `deployer()` with
 *    this deployer and `WETH9()` with WETH; each pool's own `fee()`, `tickSpacing()` and `factory()` agree;
 *  - `slot0` ends in a uint32 `feeProtocol`: 78,644,400 = 1200 | 1200 << 16, 12% per side;
 *  - `Swap` topic0 0x19b47279…dc83, a log of the WETH/USDC 100 pool decoded with the 9-field event;
 *  - deploy block: code at 16,950,686, none at 16,950,685 (binary search over archive `getCode`).
 */
export const PANCAKESWAP_V3_ETH: V3Deployment = {
  chain: "ETH",
  factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865",
  deployer: "0x41ff9AA7e16B8B1a8a8dc4f0eFacd93D02d071c9",
  initCodeHash: "0x6ce8eb472fa82df5469c6ab6d485f17c3ad13c8cd7af59b3d4a8026c5ce0f7e2",
  positionManager: "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364",
  quoter: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
  router: "0x13f4EA83D0bd40E75C8222255bc855a974568Dd4",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 16_950_686n,
};
