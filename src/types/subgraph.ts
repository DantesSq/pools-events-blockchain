/**
 * Where a deployment's subgraph lives, if it has one.
 *
 * THE SUBGRAPH IS AN ACCELERATOR, NEVER THE DESIGN. Optional on every deployment, because later
 * chains have none and log-based discovery must stand on its own. Where one exists, discovery
 * reads it up to a pinned block N and takes logs from N+1.
 *
 * Exactly one of `id` / `url`: `id` is a The Graph gateway subgraph id (the API key comes from the
 * environment, never from this file); `url` is a complete endpoint for anything self-hosted.
 */
export type SubgraphRef = ({ id: string; url?: never } | { url: string; id?: never }) & {
  /**
   * Which entity/field vocabulary the subgraph speaks ("uniswap-v2", "uniswap-v4", …). Forks
   * rename entities freely (`pairs` vs `pools`, `createdAtBlockNumber` vs `createdBlock`), so the
   * client introspects the schema and uses this only to pick the mapping — never to assume fields.
   */
  schemaFlavour: string;
};
