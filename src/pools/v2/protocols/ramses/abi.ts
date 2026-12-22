import { parseAbi, parseAbiItem } from "viem";
import { AERODROME_SYNC_EVENT } from "../aerodrome/abi";
import { UNIV2_SWAP_EVENT } from "../univ2-abi";

/**
 * Ramses V2's per-pair fee getter in bips (out of 10,000). Measured 2026-12-22 on Arbitrum One:
 * 5, 30, 75, 100 and 200 across live volatile & stable pairs. Aerodrome's `getFee(pair, stable)`
 * reverts on Ramses's factory.
 */
export const RAMSES_V2_FACTORY_ABI = parseAbi(["function pairFee(address pair) view returns (uint256)"]);

/**
 * Classic Solidly v1 `PairCreated`: `stable` is NOT indexed (3 topics, 96 bytes of data), unlike
 * Aerodrome's `PoolCreated` where `stable` is indexed. Topic0:
 * `0xc4805696c66d7cf352fc1d6bb633ad5ee82f6cb577c453024b6e0eb8306c6fc9` (verified on-chain 2026-12-22).
 */
export const RAMSES_V2_PAIR_CREATED_EVENT = parseAbiItem(
  "event PairCreated(address indexed token0, address indexed token1, bool stable, address pair, uint256 pairCount)"
);

/** Verified 2026-12-22 on live Ramses V2 pair logs: `Sync` is Solidly's uint256 width, `Swap` is canonical UniV2. */
export const RAMSES_V2_SYNC_EVENT = AERODROME_SYNC_EVENT;
export const RAMSES_V2_SWAP_EVENT = UNIV2_SWAP_EVENT;
