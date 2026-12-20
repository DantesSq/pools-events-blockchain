import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * Uniswap v2 on POLYGON. The factory and router are the ones Uniswap's v2 deployments page lists.
 *
 * VERIFIED 2026-12-20 against polygon-bor-rpc.publicnode.com, at block 99,372,694:
 *  - the router answers `factory()` with this factory and `WETH()` with WPOL
 *    0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270;
 *  - ETH's init code hash: offline CREATE2 equals `getPair` for WPOL with USDC.e, USDT and USDC,
 *    e.g. WPOL/USDC.e = 0xFC4912B5440d628D2337a16363D16a5e3a9Cba04;
 *  - 0.30%: the router's `getAmountsOut` for 1,000 WPOL equals the formula on those three pairs'
 *    reserves at the same block with 30 bps and with no other whole number of bps;
 *  - 50,008 pairs (`allPairsLength`);
 *  - deploy block: code at it and none one block earlier (polygon.drpc.org).
 *
 * The hash also derives all 50,007 pair addresses of a scan of the factory's `PairCreated` logs up to
 * block 99,352,826, whose count equalled `allPairsLength` there. That scan is not the tracker's own.
 */
export const UNISWAP_V2_POLYGON: V2Deployment = {
  chain: "POLYGON",
  factory: "0x9e5A52f57b3038F1B8EeE45F28b3C1967e22799C",
  initCodeHash: "0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f",
  router: "0xedf6066a2b290C185783862C7F4776A2C8077AD1",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 49_948_178n,
};
