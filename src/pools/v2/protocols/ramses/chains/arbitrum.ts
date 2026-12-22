import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * Ramses V2 (Solidly v1) on ARBITRUM.
 *
 * VERIFIED 2026-12-22 against arb1.arbitrum.io and arbitrum-one.rpc.sentio.xyz (head 535,698,359–535,699,303):
 *  - router answers `factory()` with this factory and `weth()` with Arbitrum WETH
 *    0x82aF49447D8a07e3bd95BD0d56f35241523fBab1 (`WETH()` reverts);
 *  - `allPairsLength()` = 313 (`allPoolsLength()` reverts);
 *  - deploy block 69,820,005 by binary search over `getCode` on Sentio archive;
 *  - factory is an upgradeable proxy (`Upgraded` at blocks 69,821,457, 70,233,108, 76,624,344,
 *    178,414,679, 182,191,696). Offline CREATE2 over `initCodeHash` + `historicalInitCodeHashes`
 *    matches ALL 313/313 live pairs (88 current, 105 from blk 76,624,344, 120 from blk 70,233,108);
 *  - `factory.pairFee(pair)` returns fee in bps (5, 30, 75, 100, 200 seen; `getFee(pair, stable)` reverts);
 *  - live `pair.getAmountOut` matches `solidlyV1GetAmountOut` with 0 wei error across 10/10 stable
 *    quotes (`USDC/USDC.e`, `USDC.e/DAI`, `WETH/RAM`, `WETH/ARB`, `WETH/wstETH`) and all volatile quotes;
 *  - pair logs: `Sync(uint256,uint256)` (`0xcf2aa508…`) and canonical UniV2 `Swap` (`0xd78ad95f…`);
 *    factory creation log: `PairCreated(indexed token0, indexed token1, bool stable, address pair, uint256)` (`0xc4805696…`);
 *  - tip-read impact: 0 `Sync(uint256,uint256)` and 0 Ramses `PairCreated` logs in 2,000 blocks.
 */
export const RAMSES_V2_ARBITRUM: V2Deployment = {
  chain: "ARBITRUM",
  factory: "0xAAA20D08e59F6561f242b08513D36266C5A29415",
  initCodeHash: "0xa77e84da9a14a7270882f31b1042615d939daabc0557e093eee47b8da9cb89de",
  historicalInitCodeHashes: [
    "0x46eb5e16f609c262a2c57fe68565ee8672558699d0968e1e84dc4dc024b331fb",
    "0x915fb916d8f48e09e22ab9a09f127a3419f9abc6d51730324f003b3c53f578cb",
    "0x685d45c41223eb1f79f95c3ca3f7788c9b60b3ae64bc08e95f84c1a113ddf384",
  ],
  router: "0xAAA87963EFeB6f7E0a2711F397663105Acb1805e",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 69_820_005n,
};
