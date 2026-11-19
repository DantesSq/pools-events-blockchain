import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * PancakeSwap v2 on Ethereum.
 *
 * ⚠️ The init code hash is NOT the BSC one — Pancake recompiled the pair for this deployment. Reusing
 * the BSC constant here derives a well-formed address with no contract at it. Read from
 * `INIT_CODE_PAIR_HASH()` on this factory and round-tripped against `getPair(WETH, USDC)` =
 * 0x2E8135bE71230c6B1B4045696d41C09Db0414226.
 *
 * There is deliberately no BASE entry: PancakeSwap shipped v3 to Base but not v2. The candidate
 * address `0x02a84c1b3BBD7401a5f7fa98a384EBC70bB5749C` that appears in cross-chain address lists
 * returns EMPTY `eth_getCode` on Base, and DexScreener's only "pancakeswap" pairs there resolve to
 * the v3 factory. `resolveV2Venue("pancakeswap", "BASE")` therefore throws, which is correct.
 */
export const PANCAKE_V2_ETH: V2Deployment = {
  chain: "ETH",
  factory: "0x1097053Fd2ea711dad45caCcc45EfF7548fCB362",
  initCodeHash: "0x57224589c67f3f30a6b0d7a1b54cf3153ab84563bc609ef41dfb34f8b2974d2d",
  router: "0xEfF92A263d31888d860bD50809A8D171709b7b1c",
  multicall3: MULTICALL3_ADDRESS,
  // find-deploy-blocks 2026-09-19 via rpc.mevblocker.io (archive), head 26014233
  deployBlock: 15_614_590n,
};
