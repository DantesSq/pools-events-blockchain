import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * Fluxion on Mantle. Uniswap v3's shapes AND Uniswap's init code hash, with three tiers: it has
 * no 0.01% one.
 *
 * The factory is the research's (`quiet-chains-research/`). The router, position manager and quoter
 * were found on the chain: the account that created the factory, 0x9754b07d10908a76aee5f2e1aa73f4b3a7e31c60,
 * created them at its next three nonces. Fluxion's docs name the same position manager.
 *
 * VERIFIED 2026-12-25 against mantle-rpc.publicnode.com and rpc.mantle.xyz, at blocks 105,047,828
 * to 105,048,047:
 *  - tiers: `feeAmountTickSpacing` 500→10, 3000→60, 10000→200 and no other among 29,799 fees
 *    asked (every fee up to 20,000, then every multiple of 100 below 1,000,000): 100→0.
 *    `poolDeployer()` reverts, so the factory deploys its pools itself;
 *  - offline CREATE2 from the factory with Uniswap's hash derives all 23 Fluxion pools that logged
 *    in 20,000 blocks from their own `token0`, `token1` and `fee`, e.g. ELSA/WMNT 3000 =
 *    0x87eA83f40fCcdb5e4a10FcC66a7a73B3F12bbf35. All 23 are at 3000; the other two tiers stand
 *    on discovery, which derives the pool of every creation log it reads: 141 seen, 500 and 10000
 *    among them, and none rejected;
 *  - router, position manager and quoter each answer `factory()` with this factory and `WETH9()`
 *    with WMNT 0x78c1b0C915c4FAA5FffA6CAbf0219DA63d7f4cb8. Their code holds, in turn, the 8-field
 *    `exactInputSingle` with `multicall(bytes[])` (the original SwapRouter), `positions(uint256)`,
 *    and QuoterV2's `quoteExactInputSingle`;
 *  - `slot0` is seven words ending in a uint8 `feeProtocol` (68 on ELSA/WMNT: a quarter per side)
 *    and `unlocked`;
 *  - `Swap`: the 9 logs of ELSA/WMNT in 10,000 blocks carry Uniswap's topic0, and the last (block
 *    105,047,716) equals the pool's `slot0` and `liquidity()` at its block;
 *  - `Burn`: the newest of USDT0/WETH (block 105,020,236) lowered `ticks(tickLower).liquidityNet`
 *    by exactly its `amount`;
 *  - deploy block: a binary search over `getCode` on rpc.mantle.xyz; that block holds the creating
 *    transaction. Mined 2025-11-17.
 */
export const FLUXION_V3_MANTLE: V3Deployment = {
  chain: "MANTLE",
  factory: "0xF883162Ed9c7E8EF604214c964c678E40c9B737C",
  initCodeHash: "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54",
  positionManager: "0x2b70C4e7cA8E920435A5dB191e066E9E3AFd8DB3",
  quoter: "0x3E4eE18Ac7280813236a1EB850679Da5322E14CE",
  router: "0x5628a59dF0ECAC3f3171f877A94bEb26BA6DFAa0",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 87_630_777n,
  poolKeyTable: { 500: 10, 3000: 60, 10000: 200 },
};
