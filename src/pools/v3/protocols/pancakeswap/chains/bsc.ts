import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * PancakeSwap v3 on BNB Smart Chain. ETH's addresses and init code hash.
 *
 * The factory and position manager are the ones PancakeSwap's docs list for BSC, and `deployer` is
 * what that factory answers. The quoter's and router's addresses came from no page read here: they
 * stand on the checks below alone.
 *
 * VERIFIED 2026-12-23 against bsc.rpc.sentio.xyz, at blocks 141,003,632 and 141,003,633:
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 2500→50, 10000→200, and 3000→0;
 *  - `factory.poolDeployer()` is `deployer` and `deployer.factoryAddress()` the factory; offline
 *    CREATE2 from `deployer` equals `getPool` for WBNB/USDT at the four tiers, e.g. 500 =
 *    0x36696169C63e42cd08ce11f5deeBbCeBae652050;
 *  - `slot0` of those four pools ends in the uint32 `feeProtocol` (216,272,100 = 33% per side at
 *    100, 34% at 500, 32% at 2500 and 10000), and each pool's own `fee()`, `tickSpacing()` and
 *    `factory()` agree;
 *  - position manager, quoter and router all answer `factory()` with this factory; position manager
 *    and router answer `WETH9()` with WBNB 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
 *  - deploy block: by binary search over `getCode` on sentio; bsc-mainnet.public.blastapi.io gives
 *    code at it (5,151 bytes) and none one block earlier. Mined 2023-04-01.
 *
 * NOT CHECKED here, unlike Base: that no tier exists beyond those four (five fees were asked, not
 * 29,799), `deployer()` on the three periphery contracts, whether the router takes SwapRouter02's
 * calls, and a `Swap` log with Pancake's own topic0 on this chain.
 */
export const PANCAKESWAP_V3_BSC: V3Deployment = {
  chain: "BSC",
  factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865",
  deployer: "0x41ff9AA7e16B8B1a8a8dc4f0eFacd93D02d071c9",
  initCodeHash: "0x6ce8eb472fa82df5469c6ab6d485f17c3ad13c8cd7af59b3d4a8026c5ce0f7e2",
  positionManager: "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364",
  quoter: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
  router: "0x13f4EA83D0bd40E75C8222255bc855a974568Dd4",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 26_956_207n,
};
