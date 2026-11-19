import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V2Deployment } from "../../../core/types";

/**
 * SushiSwap v2 on Ethereum.
 *
 * Sushi's factory spells the getter `pairCodeHash()`, not `INIT_CODE_PAIR_HASH()`. Read from the
 * chain and round-tripped against `getPair(WETH, USDT)` = 0x06da0fd433C1A5d7a4faa01111c044910A184553.
 */
export const SUSHI_V2_ETH: V2Deployment = {
  chain: "ETH",
  factory: "0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac",
  initCodeHash: "0xe18a34eb0e04b04f7a0ac29a6e80748dca96319b42c54d679cb821dca90c6303",
  router: "0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F",
  multicall3: MULTICALL3_ADDRESS,
  // find-deploy-blocks 2026-09-19 via rpc.mevblocker.io (archive), head 26014233
  deployBlock: 10_794_229n,
};
