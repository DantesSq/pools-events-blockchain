import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * SushiSwap v2 on POLYGON. The factory's address is SushiSwap's on Arbitrum and BSC, and its v3
 * factory on Base: identity is the chain and the address together (`factory-index.ts`).
 *
 * The router's address came from no page of SushiSwap's: it stands on the check below alone.
 *
 * VERIFIED 2026-12-20 against polygon-bor-rpc.publicnode.com, at block 99,372,694:
 *  - the router answers `factory()` with this factory and `WETH()` with WPOL
 *    0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270;
 *  - ETH's SushiSwap hash: offline CREATE2 equals `getPair` for WPOL with USDC.e, USDT and USDC,
 *    e.g. WPOL/USDC.e = 0xcd353F79d9FADe311fC3119B841e1f456b54e858;
 *  - 0.30%: the router's `getAmountsOut` for 1,000 WPOL equals the formula on those three pairs'
 *    reserves at the same block with 30 bps and with no other whole number of bps;
 *  - 11,133 pairs (`allPairsLength`);
 *  - deploy block: code at it and none one block earlier (polygon.drpc.org).
 *
 * The hash also derives all 11,133 pair addresses of a scan of the factory's `PairCreated` logs up
 * to block 99,352,826, whose count equalled `allPairsLength` there. That scan is not the tracker's
 * own.
 */
export const SUSHI_V2_POLYGON: V2Deployment = {
  chain: "POLYGON",
  factory: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4",
  initCodeHash: "0xe18a34eb0e04b04f7a0ac29a6e80748dca96319b42c54d679cb821dca90c6303",
  router: "0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 11_333_218n,
};
