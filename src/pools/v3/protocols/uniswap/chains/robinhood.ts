import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * Uniswap v3 on Robinhood Chain (Arbitrum Orbit, chain id 4663).
 *
 * VERIFIED 2026-09-14 against rpc.mainnet.chain.robinhood.com:
 *  - factory has code (24,535 bytes); created at block 8930, tx 0x8add72fb…a7cff8977;
 *  - fee tiers: constructor 500→10, 3000→60, 10000→200, plus `enableFeeAmount(100, 1)` at block 8931 —
 *    no other FeeAmountEnabled through the head, and `feeAmountTickSpacing(100)` reads 1 live. That is
 *    Uniswap's default table, so no `poolKeyTable` override;
 *  - canonical init code hash: offline CREATE2 derivation equals `getPool(WETH, USDG, 500)` =
 *    0x69BfaF19C9f377BB306a89aEd9F6B07e2c1a8d9a, and NVDA/WETH/3000, CRM/USDG/10000 and PONS/WETH/10000
 *    as well;
 *  - SwapRouter02's `factory`/`WETH9`/`positionManager` match; QuoterV2 `quoteExactInputSingle`
 *    0.01 WETH→USDG @500 equals an offline single-step computation.
 *
 * Pons V1 launches are pools of THIS factory at fee 10000 (the Pons `TokenLaunched.pool` equals the
 * same tx's `PoolCreated.pool`) — they need no protocol of their own.
 *
 * No `tickMutation`: the mutation-verify gate has not run on this chain, so windows are never carried
 * across blocks on event evidence here.
 */
export const UNISWAP_V3_ROBINHOOD: V3Deployment = {
  chain: "ROBINHOOD",
  factory: "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA",
  initCodeHash: "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54",
  positionManager: "0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3",
  quoter: "0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7",
  router: "0xCaf681a66D020601342297493863E78C959E5cb2",
  deployBlock: 8_930n,
  multicall3: MULTICALL3_ADDRESS,
};
