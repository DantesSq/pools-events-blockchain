import { zeroAddress } from "viem";
import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * Aerodrome Slipstream on BASE: three factories, all listed by Aerodrome's FactoryRegistry
 * (`0x5C3F…37C0`, `poolFactories()`), numbered here by deploy block.
 *
 * VERIFIED 2026-12-27 against mainnet.base.org at blocks 75,997,980 to 75,999,079, for ALL THREE:
 *  - deploy block by binary search over `getCode` (27 or 28 reads each);
 *  - `poolImplementation()` and `swapFeeModule()` as written below; the three implementations hold
 *    the same 24,279 bytes but for the compiler's 53-byte trailer, so the pool maths are one;
 *  - the three fee modules are `DynamicSwapFeeModule`, an exact match on Sourcify, each answering
 *    `factory()` with its own factory and `defaultScalingFactor()` with 0;
 *  - a pool is an ERC-1167 clone and no `initCodeHash` is pinned: offline CREATE2 from
 *    `poolImplementation` equals the pool for 37 of 37 pools, sampled from `allPools` (first, middle
 *    and last) and from `getPool(WETH, USDC, spacing)`, and each pool answers `factory()` with its own;
 *  - `slot0` is 6 words, the sixth `unlocked`;
 *  - the tracker's own readers on sentio at block 76,007,956: `readV3Snapshot` held one WETH/USDC
 *    pool of each factory and a second of the first (250 ticks, none failed), and `V3PoolFees` read
 *    36 pools in one request, 5 of them as moving, every fee equal to `fee()` asked of
 *    mainnet.base.org without a gas cap at that block.
 *
 * Pools (`allPoolsLength`) and enabled spacings (`tickSpacings`) that day:
 *  - 1 `0x5e7B…809A`: 3,789 pools; 1, 10, 50, 100, 200, 2000
 *  - 2 `0xaDe6…716a`: 2,321 pools; 1, 10, 50, 100, 200, 500, 2000
 *  - 3 `0xf8f2…61Ef`: 6,267 pools; 1, 10, 50, 80, 100, 150, 200, 500, 2000 (80 and 150 were not
 *    there in August 2026)
 *
 * FOR 1 AND 3 ONLY:
 *  - position manager, quoter and router each answer `factory()` with their factory;
 *  - `walkExactInput` with `fee()` read at the same block equals the quoter to the wei on 15 of 15
 *    quotes it could fill (2 pools each, both directions, up to 6 initialized ticks crossed, block
 *    75,999,079); 9 more were over the ticks read and refused, which is not a mismatch;
 *  - a `PoolCreated` log of the last day decodes strictly and re-derives its pool.
 *
 * NOT VERIFIED:
 *  - 2's position manager, quoter and router are not known and are left as `zeroAddress` (the
 *    tracker calls none of them); its maths rest on the identical pool code, and no creation log of
 *    it was read (none in its last 60,000 blocks);
 *  - `Swap`, `Mint` and `Burn` as Uniswap's topic0 and fields come from the scanner repo's replay of
 *    August 2026 on 1 and 3, not read again.
 */
export const AERODROME_SLIPSTREAM_BASE_1: V3Deployment = {
  chain: "BASE",
  factory: "0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A",
  poolImplementation: "0xeC8E5342B19977B4eF8892e02D8DAEcfa1315831",
  feeModule: "0x090b2A6bb475c00e2256e2095A60887cD710803b",
  positionManager: "0x827922686190790b37229fd06084350E74485b72",
  quoter: "0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0",
  router: "0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 13_843_704n,
};

export const AERODROME_SLIPSTREAM_BASE_2: V3Deployment = {
  chain: "BASE",
  factory: "0xaDe65c38CD4849aDBA595a4323a8C7DdfE89716a",
  poolImplementation: "0x942e97a4c6FdC38B4CD1c0298D37d81fDD8E5A16",
  feeModule: "0xF4Ecd78EBEB6d36CF7f80B5B6B41453515fe2785",
  positionManager: zeroAddress,
  quoter: zeroAddress,
  router: zeroAddress,
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 36_953_918n,
};

/** The scanner repo's "gen-2". */
export const AERODROME_SLIPSTREAM_BASE_3: V3Deployment = {
  chain: "BASE",
  factory: "0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef",
  poolImplementation: "0xc770898522D2A9c8Da7A10D63989b6b58305B665",
  feeModule: "0x87D8f999BBa9343E8099552426775B51C338E8CB",
  positionManager: "0xe1f8cd9AC4e4A65F54f38a5CdAfCA44f6dD68b53",
  quoter: "0x514c8B5f54112481E28028F1166Bd78501089259",
  router: "0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 44_394_724n,
};
