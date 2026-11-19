import type { V2Deployment } from "../../../core/types";
import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";

/**
 * Uniswap v2 on Robinhood Chain (Arbitrum Orbit, chain id 4663).
 *
 * VERIFIED 2026-09-14 against rpc.mainnet.chain.robinhood.com (block ~62.94M):
 *  - factory has code (13,859 bytes); created at block 8928, tx 0x2fc08b6c…81edaf7 (a nonce-0
 *    contract creation by 0x9701fb0a…a52 — the factory's source is not on Sourcify);
 *  - Router02 (block 8929, verified on Sourcify) returns this `factory()` and WETH
 *    0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
 *  - the init code hash is Uniswap's canonical pair hash: offline CREATE2 derivation equals
 *    `getPair(WETH, USDG)` = 0x8803c117ccae7B5146297876c2A25DF135141C4d and
 *    `getPair(NVDA, WETH)` = 0x2f358Bb14dAEFF19Dd21782aFFC86171462E11B9;
 *  - `router.getAmountsOut(1e18, [WETH, USDG])` equals the 997/1000 constant-product formula to the
 *    unit (fee is hardcoded; `feeTo` is set, which mints LP shares and never changes swap output).
 *
 * `PairCreated(address indexed token0, address indexed token1, address pair, uint256)` =
 * 0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9. ~42.6k pairs (allPairsLength).
 */
export const UNISWAP_V2_ROBINHOOD: V2Deployment = {
  chain: "ROBINHOOD",
  factory: "0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f",
  initCodeHash: "0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f",
  router: "0x89e5DB8B5aA49aA85AC63f691524311AEB649eba",
  multicall3: MULTICALL3_ADDRESS,
  // confirmed by find-deploy-blocks 2026-09-22 (head 69,253,557), now that ROBINHOOD has a chain
  // config; agrees with the header above
  deployBlock: 8_928n,
};
