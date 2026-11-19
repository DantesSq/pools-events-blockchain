import { mkdirSync, writeFileSync } from "node:fs";
import { getChainConfig } from "@/chains";
import { getFlavour } from "@/tracker/discovery/flavours";
import { createGraphqlClient, subgraphUrl, type GraphqlClient } from "@/tracker/discovery/graphql";
import { SubgraphDiscoverySource } from "@/tracker/discovery/subgraph-source";
import { findDiscoveryDeployment } from "@/tracker/discovery/targets";
import { createRpcPool } from "@/tracker/providers/pool";

/**
 * Records a SHORT real subgraph session — `_meta`, schema introspection, the first pages — for
 * deterministic offline replay (`subgraph-fixture.test.ts`).
 *
 *   bun src/tools/record-subgraph-fixture.ts ETH v2 uniswap
 *   bun src/tools/record-subgraph-fixture.ts ETH v4 uniswap
 *
 * LIVE: 4 gateway queries on GRAPH_API_KEY plus 2 RPC reads. The fixture holds public data only —
 * queries, variables, responses, the pinned block. Never the URL, which carries the key.
 */

const [chainName, family, protocolId] = process.argv.slice(2);
if (!chainName || !family || !protocolId) {
  console.error("usage: bun src/tools/record-subgraph-fixture.ts <CHAIN> <v2|v4> <protocol>");
  process.exit(1);
}
const PAGES = 2;
const PAGE_SIZE = 5;

const config = getChainConfig(chainName);
const deployment = findDiscoveryDeployment(config.chain, family, protocolId);
const { subgraph, target } = deployment;
if (!subgraph) {
  console.error(`${family} ${protocolId} on ${config.chain} has no subgraph declared`);
  process.exit(1);
}

const exchanges: { query: string; variables?: Record<string, unknown>; data: unknown }[] = [];
const real = createGraphqlClient({ url: subgraphUrl(subgraph), label: `${protocolId} ${family} subgraph` });
const recording: GraphqlClient = {
  async query<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    const data = await real.query<T>(query, variables);
    exchanges.push({ query, variables, data });
    return data;
  },
};

const pool = createRpcPool({ config });
const head = await pool.use({ role: "head" }, (client) => client.getBlockNumber());
const source = new SubgraphDiscoverySource({
  client: recording,
  flavour: getFlavour(subgraph.schemaFlavour),
  target,
  confirmations: config.discoveryConfirmations,
  maxLagBlocks: 300,
  getHead: async () => head,
  getBlockHash: (blockNumber) => pool.use({ role: "head" }, async (client) => (await client.getBlock({ blockNumber })).hash),
  pageSize: PAGE_SIZE,
});

const pin = await source.pin();
let pages = 0;
let after: string | undefined;
for (;;) {
  const page = await source.page({ from: deployment.deployBlock, pin, after });
  if (!page) break;
  console.log(`page ${++pages}: ${page.records.length} records, ${page.rejected} rejected`);
  if (pages === PAGES || page.last) break;
  after = page.cursor;
}

const dir = "src/tracker/discovery/__fixtures__";
const file = `${dir}/${protocolId}-${family}.${config.chain}.json`;
mkdirSync(dir, { recursive: true });
writeFileSync(
  file,
  JSON.stringify(
    {
      recordedAt: new Date().toISOString(),
      chain: config.chain,
      family,
      protocol: protocolId,
      schemaFlavour: subgraph.schemaFlavour,
      sourceAddress: target.sourceAddress,
      deployBlock: deployment.deployBlock.toString(),
      head: head.toString(),
      pin: { number: pin.number.toString(), hash: pin.hash },
      pageSize: PAGE_SIZE,
      exchanges,
    },
    null,
    2
  ) + "\n"
);
console.log(`\nwrote ${file} (${exchanges.length} exchanges, pinned at ${pin.number})`);
