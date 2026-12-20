import { MULTICALL3_ADDRESS } from "@/evm/evm-chains";
import type { V3Deployment } from "../../../core/types";

/**
 * PancakeSwap v3 on ARBITRUM. ETH's addresses and init code hash, except the router.
 *
 * The router's address came from no page of PancakeSwap's: it stands on the check below alone.
 *
 * VERIFIED 2026-12-20 against arb1.arbitrum.io, at block 535,046,335:
 *  - tiers: `feeAmountTickSpacing` 100→1, 500→10, 2500→50, 10000→200, and no other among 29,799
 *    fees asked: every fee up to 20,000, then every multiple of 100 below 1,000,000;
 *  - `factory.poolDeployer()` is `deployer` and `deployer.factoryAddress()` the factory; offline
 *    CREATE2 from `deployer` equals `getPool` for WETH/USDC at the four tiers, e.g. 500 =
 *    0xd9e2a1a61B6E61b275cEc326465d417e52C1b95c;
 *  - position manager, quoter and router all answer `factory()` with this factory, `deployer()`
 *    with `deployer` and `WETH9()` with WETH 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;
 *  - the router takes SwapRouter02's calls: a simulated 7-field `exactInputSingle` reaches the
 *    token transfer ("STF"), the 8-field one finds no function, and the code holds the selectors
 *    accordingly;
 *  - deploy block: the factory's first nine logs are in it, all of transaction
 *    0xeb96cde6…7ac46ca16d, the first an `OwnerChanged` from the zero address, which only its
 *    constructor emits. Not the usual proof by `getCode` at the block and the one before: arb1,
 *    drpc and publicnode gave no state that old from the laptop.
 *
 * NOT CHECKED here, unlike Base: `slot0`'s uint32 `feeProtocol` and a `Swap` log with Pancake's own
 * topic0 on this chain.
 *
 * The hash and deployer also derive all 981 pool addresses of a scan of the factory's `PoolCreated`
 * logs up to block 534,951,823. That scan is not the tracker's own, and a v3 factory has no count
 * to hold it to.
 */
export const PANCAKESWAP_V3_ARBITRUM: V3Deployment = {
  chain: "ARBITRUM",
  factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865",
  deployer: "0x41ff9AA7e16B8B1a8a8dc4f0eFacd93D02d071c9",
  initCodeHash: "0x6ce8eb472fa82df5469c6ab6d485f17c3ad13c8cd7af59b3d4a8026c5ce0f7e2",
  positionManager: "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364",
  quoter: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
  router: "0x32226588378236Fd0c7c4053999F88aC0e5cAc77",
  multicall3: MULTICALL3_ADDRESS,
  deployBlock: 101_028_949n,
};
