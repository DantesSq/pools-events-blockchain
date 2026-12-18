import { parseAbi } from "viem";
import { getChainConfig } from "@/chains";
import { allV2Venues } from "@/pools/v2/protocols/registry";
import { findDeployBlock } from "@/tracker/providers/deploy-block";
import { discoveryDeployments } from "@/tracker/discovery/targets";
import { createRpcPool } from "@/tracker/providers/pool";

/**
 * Finds `deployBlock` for every registered v2 and v3 factory and v4 PoolManager on a chain, and checks
 * the chain config's `wrappedNative` against each v2 router's own `WETH()`.
 *
 *   bun src/tools/find-deploy-blocks.ts ETH
 *
 * LIVE, read-only, ~25 `eth_getCode` calls per contract against an ARCHIVE endpoint. Deploy
 * blocks are never typed from memory: this prints them, and `deploy-blocks.live.test.ts`
 * re-verifies what was pasted.
 */

const chainName = process.argv[2];
if (!chainName) {
  console.error("usage: bun src/tools/find-deploy-blocks.ts <CHAIN>");
  process.exit(1);
}
const config = getChainConfig(chainName);
const pool = createRpcPool({ config });
const archive = { role: "state", needsArchive: true } as const;

const head = await pool.use({ role: "head" }, (client) => client.getBlockNumber());
console.log(`${config.chain}, head ${head}\n`);

for (const { target } of discoveryDeployments(config.chain)) {
  const hasCodeAt = (blockNumber: bigint) =>
    pool.use(archive, async (client) => (await client.getCode({ address: target.sourceAddress, blockNumber })) !== undefined);
  const block = await findDeployBlock(hasCodeAt, head);
  console.log(`${`${target.family} ${target.protocol}`.padEnd(20)} ${target.sourceAddress}  deployBlock ${block}`);
}

const WETH_ABI = parseAbi(["function WETH() view returns (address)"]);
console.log(`\nwrappedNative in config: ${config.wrappedNative.address}`);
// only Uniswap's router is known to answer `WETH()`; Aerodrome's source names it `weth()` (not called)
for (const venue of allV2Venues().filter((v) => v.deployment.chain === config.chain && v.protocol.flavor === "univ2")) {
  const weth = await pool.use({ role: "state" }, (client) =>
    client.readContract({ address: venue.deployment.router, abi: WETH_ABI, functionName: "WETH" })
  );
  const matches = weth.toLowerCase() === config.wrappedNative.address.toLowerCase();
  console.log(`  ${venue.protocol.id.padEnd(12)} router.WETH() = ${weth}  ${matches ? "MATCH" : "MISMATCH"}`);
}
