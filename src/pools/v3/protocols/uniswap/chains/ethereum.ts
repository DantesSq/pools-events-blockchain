import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/** Uniswap v3 on Ethereum — the original deployment. Same init code hash as every other chain. */
export const UNISWAP_V3_ETH: V3Deployment = {
  chain: "ETH",
  factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
  initCodeHash: "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54",
  positionManager: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88",
  quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  router: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 12_369_621n,
};
