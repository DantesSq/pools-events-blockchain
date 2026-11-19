import { describe, expect, it } from "bun:test";
import { ETHEREUM } from "@/chains/ethereum";
import { UNISWAP_V2_ETH } from "@/pools/v2/protocols/uniswap/chains/ethereum";
import { createRpcPool } from "../../providers/pool";
import { getFlavour } from "../flavours";
import { createGraphqlClient, subgraphUrl } from "../graphql";
import { SubgraphDiscoverySource } from "../subgraph-source";

/**
 * The live half of subgraph discovery: the real gateway, the real schema, one full page.
 *
 * Gate: TRACKER_LIVE=1, and GRAPH_API_KEY in the environment (Bun loads the root `.env`).
 * Costs three gateway queries.
 */

const LIVE = process.env.TRACKER_LIVE === "1";
const maybe = LIVE ? describe : describe.skip;

maybe("uniswap v2 subgraph — live", () => {
  it("is healthy, pins behind head, and its first full page maps without a rejection", async () => {
    const subgraph = UNISWAP_V2_ETH.subgraph!;
    const pool = createRpcPool({ config: ETHEREUM });
    const getHead = () => pool.use({ role: "head" }, (client) => client.getBlockNumber());
    const source = new SubgraphDiscoverySource({
      client: createGraphqlClient({ url: subgraphUrl(subgraph), label: "uniswap v2 subgraph" }),
      flavour: getFlavour(subgraph.schemaFlavour),
      target: {
        chain: "ETH",
        family: "v2",
        protocol: "uniswap",
        sourceAddress: UNISWAP_V2_ETH.factory.toLowerCase() as `0x${string}`,
      },
      confirmations: ETHEREUM.discoveryConfirmations,
      maxLagBlocks: 300,
      getHead,
      getBlockHash: (blockNumber) => pool.use({ role: "head" }, async (client) => (await client.getBlock({ blockNumber })).hash),
    });

    const pin = await source.pin();
    const head = await getHead();
    expect(head - pin.number).toBeGreaterThanOrEqual(BigInt(ETHEREUM.discoveryConfirmations));
    expect(pin.hash).toMatch(/^0x[0-9a-f]{64}$/);

    const page = await source.page({ from: UNISWAP_V2_ETH.deployBlock, pin });
    expect(page?.records).toHaveLength(1000);
    expect(page?.rejected).toBe(0);
  }, 90_000);
});
