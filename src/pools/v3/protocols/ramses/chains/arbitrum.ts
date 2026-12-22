import { zeroAddress } from "viem";
import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * Ramses V2 CL (`ramses-v2`) on ARBITRUM.
 *
 * VERIFIED 2026-12-22 against arb1.arbitrum.io and arbitrum-one.rpc.sentio.xyz (head 535,702,506–535,703,411):
 *  - deploy block 90,593,047 by binary search over `getCode` on Sentio archive;
 *  - 6 enabled fee tiers (`feeAmountTickSpacing` & all 6 `FeeAmountEnabled` logs):
 *    50→1, 100→1, 250→5, 500→10, 3000→60, 10000→200;
 *  - `POOL_INIT_CODE_HASH()` = `0x1565b129…135d` unchanged across all factory upgrades: offline
 *    CREATE2 directly from `factory` (keyed by `uint24 fee`) matches ALL 409/409 `PoolCreated` logs;
 *  - 133/409 pools have active liquidity > 0; 116/409 have a live `currentFee()` different from
 *    their immutable initial `fee()` (e.g. `0x6cE9…8f7e` initial 500 → live `currentFee() = 1500`);
 *  - NPM (`0xAA27…10EF`), Router (`0xAA23…5A90`), Quoter (`0xAA20…3b20`) all answer `factory()`
 *    with this factory and `WETH9()` with Arbitrum WETH `0x82aF…Bab1`;
 *  - `ticks(int24)` returns 10 words (2 extra Ramses ve(3,3) fields), decoded cleanly by `V3_POOL_ABI`'s
 *    head-only 4-word `ticks` ABI; `walkExactInput` using `currentFee()` matches Quoter `0xAA20…3b20`
 *    with 0 wei diff across multiple initialized ticks crossed (`0x6cE9…`, `0x1251…`);
 *  - pool `Swap`, `Mint`, `Burn`, and factory `PoolCreated` are all canonical UniV3 topic0s (zero
 *    new tip-read topics on Arbitrum).
 */
export const RAMSES_V2_CL_ARBITRUM: V3Deployment = {
  chain: "ARBITRUM",
  factory: "0xAA2cd7477c451E703f3B9Ba5663334914763edF8",
  initCodeHash: "0x1565b129f2d1790f12d45301b9b084335626f0c92410bc43130763b69971135d",
  positionManager: "0xAA277CB7914b7e5514946Da92cb9De332Ce610EF",
  quoter: "0xAA20EFF7ad2F523590dE6c04918DaAE0904E3b20",
  router: "0xAA23611badAFB62D37E7295A682D21960ac85A90",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 90_593_047n,
};

/**
 * Ramses V3 CL (`ramses`) on ARBITRUM.
 *
 * VERIFIED 2026-12-22 against arb1.arbitrum.io and arbitrum-one.rpc.sentio.xyz (head 535,702,506–535,703,411):
 *  - deploy block 420,275,313 by binary search over `getCode` on Sentio archive;
 *  - keyed by `int24 tickSpacing` (`getPool(a, b, int24)`): 5 enabled spacings across all 50
 *    `PoolCreated` logs: 1 (initial fee 100), 5 (250), 10 (500), 50 (3000), 100 (10000);
 *  - `deployer` (`RamsesV3PoolDeployer` `0xb722…CECD`, stored in factory slot 0) + `initCodeHash`
 *    `0x892f127e…c685` (extracted from `RamsesV3PositionManager` bytecode) derives ALL 50/50
 *    `PoolCreated` addresses offline with `int24` salt;
 *  - 40/50 pools have active liquidity > 0; 15/50 have changed `pool.fee()` from their initial fee
 *    (e.g. `USDC/USDC.e` `0xA53D…77C8` ts=1, createdFee=100, live `fee()=2`, 4,004 swaps in 5M blocks);
 *  - NPM (`0x807a…4CbC`) answers `deployer() = 0xb722…CECD` and `WETH9() = 0x82aF…Bab1`;
 *  - live Swap replay on `USDC/USDC.e` (`0x13098f3b…`, block 535,703,290) matches `walkExactInput`
 *    at `fee = 2` with 0 wei diff (`102,202,171 → 102,202,740`);
 *  - `Swap`, `Mint`, `Burn`, and `PoolCreated` are all canonical UniV3 topic0s (zero new tip-read
 *    topics on Arbitrum).
 *
 * NOT VERIFIED (not used by the tracker): standalone `router` and `quoter` are left as `zeroAddress`
 * rather than guessing unverified addresses.
 */
export const RAMSES_V3_ARBITRUM: V3Deployment = {
  chain: "ARBITRUM",
  factory: "0xd0019e86edB35E1fedaaB03aED5c3c60f115d28b",
  deployer: "0xb722efaAbe807FAeA16068f595EaA9aa1a62CECD",
  initCodeHash: "0x892f127ed4b26ca352056c8fb54585a3268f76f97fdd84d5836ef4bda8d8c685",
  positionManager: "0x807a31EF83342D279a1F7708Adbc3492405A4CbC",
  quoter: zeroAddress,
  router: zeroAddress,
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 420_275_313n,
};
