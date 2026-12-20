import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V4Deployment } from "../../../core/types";

/**
 * Uniswap v4 on ARBITRUM. The four addresses are the ones Uniswap's v4 deployments page lists.
 *
 * VERIFIED 2026-12-20 against arb1.arbitrum.io, at block 535,046,335:
 *  - stateView, positionManager and quoter all answer `poolManager()` with this manager;
 *  - deploy block: the manager's first log is in it, of transaction 0x6ef4f5c1…df2f2e1ad, an
 *    `OwnershipTransferred` from the zero address, which only its constructor emits. Not the usual
 *    proof by `getCode` at the block and the one before: arb1, drpc and publicnode gave no state
 *    that old from the laptop.
 *
 * `deriveV4PoolId` gives the id of all 47,033 `Initialize` logs of a scan of the manager up to block
 * 534,951,823. That scan is not the tracker's own, and the manager has no count to hold it to.
 *
 * No `tickMutation`: the v4 mutation-verify gate has not run for this deployment.
 */
export const UNISWAP_V4_ARBITRUM: V4Deployment = {
  chain: "ARBITRUM",
  poolManager: "0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32",
  stateView: "0x76Fd297e2D437cd7f76d50F01AfE6160f86e9990",
  positionManager: "0xd88F38F930b7952f2DB2432Cb002E7abbF3dD869",
  quoter: "0x3972C00f7ed4885e145823eb7C655375d275A1C5",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 297_842_872n,
};
