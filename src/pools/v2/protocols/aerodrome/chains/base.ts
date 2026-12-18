import type { V2Deployment } from "../../../core/types";
import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";

/**
 * Aerodrome's v2 factory on BASE, the first of the four the registry
 * 0x5C3F18F06CC09CA1910767A34a20F771039E37C0 lists in `poolFactories()`.
 *
 * VERIFIED 2026-12-18 against BASE, pinned block 72,035,617:
 *  - `implementation()` is `poolImplementation`, and `solidlyCloneInitCodeHash` of it is
 *    `initCodeHash`: pools are ERC-1167 clones, so the hash follows the implementation and a
 *    factory that changed it would move every derived address;
 *  - `getPool` of 7 pairs with both `stable` flags found 12 pools, each equal to the offline
 *    CREATE2 derivation; WETH/USDC is 0xcDAC0d6c6C59727a65F871236188350531885C43 volatile and
 *    0x3548029694fbB241D45FB24Ba0cd9c9d4E745f16 stable;
 *  - 30,126 pools (`allPoolsLength`);
 *  - deploy block: the first block with code, by binary search over `getCode`;
 *  - the factory's code (3,516 bytes) holds six event topics and no other: `PoolCreated`,
 *    `SetCustomFee(address,uint256)`, `SetFeeManager`, `SetPauser`, `SetPauseState`, `SetVoter`.
 *    So a pool's custom fee changes with a log, and the defaults (`setFee(bool,uint256)`, which
 *    the code has) change with none;
 *  - the code has no `allPairsLength` selector.
 *
 * NOT VERIFIED: `router` is the address the scanner's registry holds; nothing here calls it. From
 * Aerodrome's source, not from a call: it names the wrapped token `weth()`, not `WETH()`.
 */
export const AERODROME_V2_BASE: V2Deployment = {
  chain: "BASE",
  factory: "0x420DD381b31aEf6683db6B902084cB0FFECe40Da",
  poolImplementation: "0xA4e46b4f701c62e14DF11B48dCe76A7d793CD6d7",
  initCodeHash: "0x6f178972b07752b522a4da1c5b71af6524e8b0bd6027ccb29e5312b0e5bcdc3c",
  router: "0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 3_200_559n,
};
