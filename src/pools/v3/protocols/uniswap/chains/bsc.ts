import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * Uniswap v3 on BNB Smart Chain. NOT ETH's addresses. The factory, position manager and quoter are
 * the ones Uniswap's BNB deployments page lists. The router's address came from no page read here:
 * it stands on the check below alone.
 *
 * VERIFIED 2026-12-23 against bsc.rpc.sentio.xyz, at blocks 141,003,632 and 141,003,633:
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 3000→60, 10000→200, and 2500→0;
 *  - ETH's init code hash: offline CREATE2 equals `getPool` for WBNB/USDT at the four tiers, e.g.
 *    500 = 0x6fe9E9de56356F7eDBfcBB29FAB7cd69471a4869;
 *  - each of those four pools answers its own `fee()`, `tickSpacing()` and `factory()` accordingly,
 *    and its `slot0` decodes with Uniswap's uint8 `feeProtocol` (68 and 102);
 *  - position manager and quoter answer `factory()` with this factory and `WETH9()` with WBNB
 *    0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c; the router answers `factory()` with this factory;
 *  - deploy block: by binary search over `getCode` on sentio; bsc-mainnet.public.blastapi.io gives
 *    code at it (24,535 bytes) and none one block earlier. Mined 2023-03-09.
 *
 * NOT CHECKED here, unlike Polygon: that no tier exists beyond those four (five fees were asked,
 * not 29,799), the router's `WETH9()` and whether it takes SwapRouter02's calls, and a `Swap` log.
 */
export const UNISWAP_V3_BSC: V3Deployment = {
  chain: "BSC",
  factory: "0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7",
  initCodeHash: "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54",
  positionManager: "0x7b8A01B39D58278b5DE7e48c8449c9f4F5170613",
  quoter: "0x78D78E420Da98ad378D7799bE8f4AF69033EB077",
  router: "0xB971eF87ede563556b2ED4b1C0b0019111Dd85d2",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 26_324_014n,
};
