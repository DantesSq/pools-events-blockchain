import type { V2Deployment } from "../../../core/types";
import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";

/**
 * Uniswap v2 on BASE. Until 2026-12-18 this file held SushiSwap's contracts (now
 * `sushiswap/chains/base.ts`).
 *
 * VERIFIED 2026-12-17 against mainnet.base.org, head 71,632,128:
 *  - the router answers `factory()` with this factory and `WETH()` with
 *    0x4200000000000000000000000000000000000006;
 *  - ETH's init code hash, not the 0xe18a34eb… of SushiSwap's copy: offline CREATE2 equals
 *    `getPair(WETH, USDC)` = 0x88A43bbDF9D098eEC7bCEda4e2494615dfD9bB9C;
 *  - 3,092,920 pairs (`allPairsLength`), several times ETH's whole registry;
 *  - deploy block: the first block with code, by binary search over `getCode`; code at it and none
 *    one block earlier again on 2026-12-18 (`deploy-blocks.live.test.ts`).
 */
export const UNISWAP_V2_BASE: V2Deployment = {
  chain: "BASE",
  factory: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6",
  initCodeHash: "0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f",
  router: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 6_601_915n,
  // "uniswap-v2-base" on The Graph's explorer, found by a search, author unknown; Uniswap's docs
  // name a v2 subgraph for mainnet only. CHECKED 2026-12-18, not yet imported from: at the head with
  // no indexing errors; its `pairCount` equals `allPairsLength` at block 72,091,655 (3,093,242);
  // it holds the 97 pairs whose `PairCreated` logs are in blocks 30,000,000..30,001,999, and no
  // other. Its factory entity carries ETH's factory address, a constant of the mapping. Nothing is
  // taken on its word: the import holds every row to this factory's CREATE2 and gets coverage only
  // when the registry's count equals `allPairsLength` at the pin.
  // Not this one: 4jGhpKjW4prWoyt5Bwk1ZHUwdEmNWveJcjEyjoTZWCY9 ("base-uniswap-v2") counts 105,284
  // pairs fewer than the chain, though it held the same 97. 7XBTDn8VwHjNbuxfDDM3YgMSAiKkjSCBHiPBQpR3jdEj
  // counts as the chain does and is the spare.
  subgraph: { id: "5kQUuZHhFmFqMJ6pcQsUQcEjMh4dJNDhwcP1Fpd572ZW", schemaFlavour: "uniswap-v2" },
};
