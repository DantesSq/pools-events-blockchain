import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * KublerX v3 on KUB (KUB Chain, formerly Bitkub Chain, chain id 96). Uniswap v3's shapes with an
 * init code hash of its own: Uniswap's hash derives none of its pools.
 *
 * The factory, router and quoter are the research's (`quiet-chains-research/KUB.md`). The position
 * manager was found on the chain: the account that created the factory at its nonce 2,
 * 0x7cde3f1d8591cfe0de2cd288012f612c5482dca1, created the quoter at nonce 6, the position manager
 * at nonce 12 and the router at nonce 15. Its nonce 0 is another contract of the factory's size,
 * 0x4Ddba4DA4C10dC1FE77BbAbfF0716b7BdCAb5289, which no periphery names: not registered.
 *
 * VERIFIED 2026-12-25 against rpc.kubchain.io, at blocks 38,196,786 and after:
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 3000→60, 10000→200, Uniswap's table, and no
 *    other among 29,799 fees asked: every fee up to 20,000, then every multiple of 100 below
 *    1,000,000. `poolDeployer()` reverts, so the factory deploys its pools itself;
 *  - the hash is a constant in the code of the router and the quoter alike, and offline CREATE2
 *    with it equals `getPool` for USDT/KKUB and USDC.e/KKUB at 500, e.g. USDT/KKUB =
 *    0x7b7c3eF4dD11B2C994E5d93468F1E9586713bF0B;
 *  - router, position manager and quoter each answer `factory()` with this factory and `WETH9()`
 *    with KKUB 0x67eBD850304c70d983B2d1b93ea79c7CD6c3F6b5. The router's code holds the 8-field
 *    `exactInputSingle` with `multicall(bytes[])` and not SwapRouter02's selectors (the original
 *    SwapRouter); the quoter's holds QuoterV2's `quoteExactInputSingle`; the position manager's
 *    `name()` is "Kublerx V3 Positions NFT-V1";
 *  - `slot0` of those two pools is seven words ending in a uint8 `feeProtocol` (68 on both: a
 *    quarter per side) and `unlocked`, and each pool's own `fee()`, `tickSpacing()` and `factory()`
 *    agree;
 *  - `Swap`: 509 of the 512 logs of USDT/KKUB in 100,000 blocks carry Uniswap's topic0 (the other
 *    three are `Flash`), and the last (block 38,196,655) equals the pool's `slot0` and
 *    `liquidity()` at its block.
 *
 * NOT CHECKED: a `Mint` or `Burn` against `ticks()`. The nodes hold state for about 890 blocks
 * (45 minutes) and neither fell inside that.
 *
 * `deployBlock` IS THE EXPLORER'S, NOT A SEARCH: `find-deploy-blocks.ts` searches `getCode` at old
 * blocks, which no KUB node answers, and none holds the receipt either. kubscan.com gives the
 * creating transaction 0x91a93477a40bd5b6ed4addd39ca854d4e5d966cc888c15209c5a69bf8f43967e in this
 * block. Checked on the chain: the block's body holds that transaction, its sender and nonce give
 * this factory by CREATE, the factory logged nothing in the 100,000 blocks before and its first
 * log is in this block. Mined 2026-05-22.
 */
export const KUBLERX_V3_KUB: V3Deployment = {
  chain: "KUB",
  factory: "0xD679d310008A2595B8d3DeB83bb93EB23F9b0942",
  initCodeHash: "0x9546ad3be47a57d25b008f14ab7ab1645080ce5cd2a572bcee8ee6ee4abdef31",
  positionManager: "0xA8fa5d2774f850Fba2bC572e38b1dB340233e837",
  quoter: "0x63661462C66f13eD121f394Dc57726c1c33672de",
  router: "0xA6E95481dF6bf7FE8a75EC7A886CC287dD9DB569",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 31_936_260n,
};
