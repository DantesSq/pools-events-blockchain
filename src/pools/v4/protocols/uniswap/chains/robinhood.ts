import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V4Deployment } from "../../../core/types";

/**
 * Uniswap v4 on Robinhood Chain (Arbitrum Orbit, chain id 4663).
 *
 * THE OFFICIAL Uniswap deployment — verified bound to THIS PoolManager 2026-08-22 and re-checked
 * 2026-09-05 at block 55279987 and 2026-09-14 via rpc.mainnet.chain.robinhood.com:
 *  - runtime code present: poolManager 24,009 bytes, stateView 3,531, positionManager 23,877,
 *    V4Quoter 6,118, multicall3 3,808. (An earlier revision of this header listed exactly twice
 *    these numbers — hex-character counts — and explained them as "creation-time size"; 48,018
 *    bytes would exceed EIP-170. The addresses themselves were always right.)
 *  - PoolManager deployed at block 9070, tx 0x4fb28d49…c44c41; ProtocolFeeUpdated is live:
 *    hookless stock pools read `protocolFee` = 2048500 (500 pips each direction), so the swap fee
 *    is `calculateSwapFee(500, lpFee)` — V4Quoter agrees only with that composition
 *  - stateView.poolManager() == poolManager; positionManager.poolManager() == poolManager
 *  - quoter.poolManager() == poolManager
 *
 * BLOCKSCOUT LISTS FORK COPIES of StateView/posm/quoter bound to OTHER managers on this chain.
 * Any binding check — the conformance suite included — must be against THIS manager; a lens bound
 * elsewhere reads a different poolId namespace with entirely plausible numbers.
 *
 * RPC GOTCHA: the endpoint is behind Cloudflare and has served HTTP 403 challenge pages to
 * Bun/Node's default User-Agent. Every transport in this plane carries `dex-plane/1.0` (see
 * rpc/http-transport.ts) for exactly this reason.
 */
export const UNISWAP_V4_ROBINHOOD: V4Deployment = {
  chain: "ROBINHOOD",
  poolManager: "0x8366a39cc670b4001a1121b8f6a443a643e40951",
  stateView: "0xf3334192d15450cdd385c8b70e03f9a6bd9e673b",
  positionManager: "0x58daec3116aae6d93017baaea7749052e8a04fa7",
  quoter: "0x8dc178efb8111bb0973dd9d722ebeff267c98f94",
  multicall3: MULTICALL3_ADDRESS,
  // confirmed by find-deploy-blocks 2026-09-22 (head 69,253,557), now that ROBINHOOD has a chain
  // config; agrees with the header above
  deployBlock: 9_070n,
  // No tickMutation: the v4 mutation-verify gate has not run for this deployment.
};
