import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * Kayen v2 on CHZ (Chiliz Chain). FanX's v2 is this same factory: FanX's own site is gone and
 * Kayen's is the one that trades on it.
 *
 * VERIFIED 2026-12-25 against chiliz.publicnode.com, at block 40,484,075:
 *  - the hash is the factory's own `pairCodeHash()`, and offline CREATE2 with it equals `getPair`
 *    for wCHZ with PEPPER and with PSG, e.g. wCHZ/PEPPER = 0x5F3efAB95224dBb5490E8DDc8D2C1dAAd4c0db37;
 *  - the router answers `factory()` with this factory and `WETH()` with wCHZ
 *    0x677F7e16C7Dd57be1D4C8aD1244883214953DC47;
 *  - 0.30%: the router's `getAmountsOut` for 1,000 wCHZ equals the formula on those two pairs'
 *    reserves at the same block with 30 bps and with no other whole number of bps up to 200;
 *  - 515 pairs (`allPairsLength`);
 *  - `Sync` and `Swap` carry Uniswap v2's topic0 on the wCHZ/PEPPER pair (36 and 35 logs in 10,000
 *    blocks), and its last `Sync`, in block 40,483,497, equals `getReserves` at that block
 *    (rpc.ankr.com/chiliz, as publicnode serves no state at a past block);
 *  - deploy block: `find-deploy-blocks.ts CHZ`, a binary search over `getCode` (rpc.chiliz.com).
 *
 * No `PairCreated` fell in the last 50,000 blocks, so the creation event stands on discovery's own
 * check: every log it reads must derive its pair by CREATE2, and their count must equal the factory's.
 */
export const KAYEN_V2_CHZ: V2Deployment = {
  chain: "CHZ",
  factory: "0xE2918AA38088878546c1A18F2F9b1BC83297fdD3",
  initCodeHash: "0x4fb91ee014f2c198fe03fa69aa007f8e04f2fe96fe4444492a517fdec1063a17",
  router: "0x1918EbB39492C8b98865c5E53219c3f1AE79e76F",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 12_098_248n,
};
