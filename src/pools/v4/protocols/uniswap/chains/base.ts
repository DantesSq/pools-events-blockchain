import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V4Deployment } from "../../../core/types";

/**
 * Uniswap v4 on BASE.
 *
 * VERIFIED 2026-12-17 against mainnet.base.org, head 71,632,128:
 *  - stateView, positionManager and quoter all answer `poolManager()` with this manager;
 *  - deploy block: the first block with code, by binary search over `getCode`; code at it and none
 *    one block earlier again on 2026-12-18 (`deploy-blocks.live.test.ts`). Lists that say
 *    25,350,993 start five blocks late.
 *
 * No `tickMutation`: the v4 mutation-verify gate has not run for this deployment.
 */
export const UNISWAP_V4_BASE: V4Deployment = {
  chain: "BASE",
  poolManager: "0x498581fF718922c3f8e6A244956aF099B2652b2b",
  stateView: "0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71",
  positionManager: "0x7C5f5A4bBd8fD63184577525326123B519429bDc",
  quoter: "0x0d5e0f971ed27fbff6c2837bf31316121532048d",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 25_350_988n,
};
