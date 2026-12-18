import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * Uniswap v3 on BASE.
 *
 * VERIFIED 2026-12-17 against mainnet.base.org, head 71,632,128:
 *  - tiers: `feeAmountTickSpacing` 100→1, 200→4, 300→6, 400→8, 500→10, 3000→60, 10000→200, 2500→0;
 *  - Uniswap's init code hash: offline CREATE2 equals `getPool` for all 21 pools of WETH/USDC,
 *    WETH/cbBTC and USDC/cbBTC at the seven tiers, e.g. WETH/USDC 500 =
 *    0xd0b53D9277642d899DF5C87A3966A349A798F224;
 *  - position manager, quoter and router all answer `factory()` with this factory and `WETH9()`
 *    with WETH;
 *  - deploy block: the first block with code, by binary search over `getCode`.
 *
 * AGAIN 2026-12-18, head 72,017,651:
 *  - no tier but those seven among 29,799 fees asked: every fee up to 20,000, then every multiple
 *    of 100 below the factory's limit of 1,000,000;
 *  - the router is a SwapRouter02: a simulated 7-field `exactInputSingle` reaches the token
 *    transfer ("STF"), the 8-field one finds no function, `multicall(uint256, bytes[])` answers,
 *    and the code holds the selectors accordingly;
 *  - code at the deploy block and none one block earlier (`deploy-blocks.live.test.ts`).
 */
export const UNISWAP_V3_BASE: V3Deployment = {
  chain: "BASE",
  factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
  initCodeHash: "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54",
  positionManager: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1",
  quoter: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
  router: "0x2626664c2603336E57B271c5C0b26F421741e481",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 1_371_680n,
  // 200, 300 and 400 exist on BASE only; the table replaces the protocol's, so all seven are listed
  poolKeyTable: { 100: 1, 200: 4, 300: 6, 400: 8, 500: 10, 3000: 60, 10000: 200 },
  // Messari's index of this factory, supplied by the operator 2026-12-18 and checked that day: at
  // the head with no indexing errors, 10 of 10 sampled pools equal CREATE2, and it holds exactly
  // the 496 pools created in blocks 30,000,000..30,001,999. Gateway key: GRAPH_API_KEY.
  subgraph: { id: "FUbEPQw1oMghy39fwWBFY5fE6MXPXZQtjncQy2cXdrNS", schemaFlavour: "messari-v3" },
};
