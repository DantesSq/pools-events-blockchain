import type { V2Deployment } from "../../../core/types";
import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";

/**
 * Uniswap v2 on Ethereum — the original deployment, May 2020.
 *
 * ⚠️ Uniswap's V2Factory exposes NO init-code-hash getter (Pancake has `INIT_CODE_PAIR_HASH()`,
 * Sushi `pairCodeHash()`, Biswap `INIT_CODE_HASH()`). So unlike every other deployment in this
 * registry, this constant cannot be re-read from the chain and is validated ONLY by the CREATE2
 * round-trip. Verified against `getPair(WETH, USDC)` = 0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc.
 */
export const UNISWAP_V2_ETH: V2Deployment = {
  chain: "ETH",
  factory: "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f",
  initCodeHash: "0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f",
  router: "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D",
  multicall3: MULTICALL3_ADDRESS,
  // find-deploy-blocks 2026-09-19 via rpc.mevblocker.io (archive), head 26014233
  deployBlock: 10_000_835n,
  // Uniswap's own v2 mainnet subgraph (github.com/Uniswap/v2-subgraph), id as published in
  // Uniswap's docs and supplied by the operator 2026-09-19. Gateway key: GRAPH_API_KEY.
  subgraph: { id: "A3Np3RQbaBA6oKJgiwDJeo5T3zrYfGHPWFYayMwtNDum", schemaFlavour: "uniswap-v2" },
};
