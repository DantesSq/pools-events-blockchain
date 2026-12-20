import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V4Deployment } from "../../../core/types";

/**
 * Uniswap v4 on POLYGON. The four addresses are the ones Uniswap's v4 deployments page lists.
 *
 * VERIFIED 2026-12-20 against polygon-bor-rpc.publicnode.com, at block 99,372,723:
 *  - stateView, positionManager and quoter all answer `poolManager()` with this manager;
 *  - deploy block: code at it and none one block earlier (polygon.drpc.org).
 *
 * `deriveV4PoolId` gives the id of all 26,090 `Initialize` logs of a scan of the manager up to block
 * 99,352,826. That scan is not the tracker's own, and the manager has no count to hold it to.
 *
 * No `tickMutation`: the v4 mutation-verify gate has not run for this deployment.
 */
export const UNISWAP_V4_POLYGON: V4Deployment = {
  chain: "POLYGON",
  poolManager: "0x67366782805870060151383F4BbFF9daB53e5cD6",
  stateView: "0x5eA1bD7974c8A611cBAB0bDCAFcB1D9CC9b3BA5a",
  positionManager: "0x1Ec2eBf4F37E7363FDfe3551602425af0B3ceef9",
  quoter: "0xb3d5c3Dfc3a7aEbFF71895A7191796BFFc2c81b9",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 66_980_384n,
};
