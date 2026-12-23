import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V4Deployment } from "../../../core/types";

/**
 * Uniswap v4 on BNB Smart Chain. The four addresses are the ones Uniswap's v4 deployments page
 * lists.
 *
 * VERIFIED 2026-12-23 against bsc.rpc.sentio.xyz, at block 141,003,632:
 *  - stateView, positionManager and quoter all answer `poolManager()` with this manager;
 *  - `stateView.getSlot0` of the hookless BNB/USDT pools 100/1, 500/10 and 3000/60 gives a price
 *    and each key's fee as `lpFee`, by ids made offline;
 *  - deploy block: by binary search over `getCode` on sentio; bsc-mainnet.public.blastapi.io gives
 *    code at it (24,009 bytes) and none one block earlier. Mined 2025-01-21.
 *
 * THE PROTOCOL FEE IS ON HERE: those three pools carry 25, 125 and 500 pips each way in slot0's
 * `protocolFee`. NOT CHECKED: a quote of ours against V4Quoter on a pool with one.
 *
 * No `tickMutation`: the v4 mutation-verify gate has not run for this deployment.
 */
export const UNISWAP_V4_BSC: V4Deployment = {
  chain: "BSC",
  poolManager: "0x28e2Ea090877bF75740558f6BFB36A5ffeE9e9dF",
  stateView: "0xd13Dd3D6E93f276FAfc9Db9E6BB47C1180aeE0c4",
  positionManager: "0x7A4a5c919aE2541AeD11041A1AEeE68f1287f95b",
  quoter: "0x9F75dD27D6664c475B90e105573E550ff69437B0",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 45_970_610n,
};
