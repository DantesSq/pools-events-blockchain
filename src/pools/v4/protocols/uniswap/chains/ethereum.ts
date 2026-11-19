import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V4Deployment } from "../../../core/types";

/**
 * Uniswap v4 on Ethereum — the original deployment.
 *
 * Verified on-chain 2026-08-15 at block 25760294 via eth.drpc.org:
 *  - getCode nonzero for poolManager (24009 bytes), stateView (3531), positionManager (23877),
 *    quoter (5820)
 *  - stateView.poolManager() == poolManager; positionManager.poolManager() == poolManager
 *  - quoter.poolManager() == poolManager
 *  - all four census PoolKeys hash to poolIds that answer StateView.getSlot0 with nonzero
 *    sqrtPriceX96 AND echo their key's fee back as lpFee (98/100/100/500) — the manager binding
 *    and the hash derivation proven in one read
 * The PoolKey gate probe additionally cross-verified (2026-08-15) that every census pool's
 * Initialize log was emitted by this manager.
 */
export const UNISWAP_V4_ETH: V4Deployment = {
  chain: "ETH",
  poolManager: "0x000000000004444c5dc75cB358380D2e3dE08A90",
  stateView: "0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227",
  positionManager: "0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e",
  quoter: "0x52F0E24D1c21C8A0cB1e5a5dD6198556BD9E1203",
  multicall3: MULTICALL3_ADDRESS,
  // find-deploy-blocks 2026-09-19 via rpc.mevblocker.io (archive), head 26014233
  deployBlock: 21_688_329n,
  // A third-party v4 mainnet subgraph, supplied by the operator and vetted 2026-09-20 (see
  // `V4_FEE_FIELD` in tracker/discovery/flavours.ts): healthy, right PoolManager, and four
  // 10k-block windows matched the chain's Initialize logs exactly. Gateway key: GRAPH_API_KEY.
  //
  // NOT Uniswap's own (DiYPVdygkfjDWhbxGSqAQxwBKmfKnkWQojqeM2rkLb3G, github.com/Uniswap/v4-subgraph):
  // that one has carried hasIndexingErrors since block 23,974,302 and the gateway refuses every
  // data query against a later block — no attestation. Switch back only if it is republished.
  subgraph: { id: "8B2wKxnkciCTc5HSgsAojF6vhKn6wxQ1nVecYzMge1hA", schemaFlavour: "v4-fee-field" },
  // VERIFIED for THIS deployment by the fixed-region replay (`src/tools/v4-mutation-verify.ts`):
  // zero missed mutations across every interval where a monitored pool's window changed, with a
  // full topic-completeness sweep of the manager's pool-scoped logs. The topic is the
  // ModifyLiquidity selector derived from POOL_MANAGER_EVENTS — Initialize is deliberately
  // excluded (slot0-only; pool creation belongs to the PoolKey-recovery lane, as the tool's
  // header proves out).
  tickMutation: {
    topics0: ["0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec"],
    evidence:
      "v4-mutation-verify 2026-08-15 ETH 0x000000000004444c5dc75cB358380D2e3dE08A90 blocks " +
      "[25740015, 25762415] pools=4 intervals=38x600 words=6 observations=11 covered=11 missed=0 " +
      "unobservedDeclared=2 unproven=0 poolsWithEvidence=3 state=eth-mainnet.g.alchemy.com " +
      "logs=rpc.mevblocker.io initialize=excluded(slot0-only,creation-lane)",
  },
};
