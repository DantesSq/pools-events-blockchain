import { describe, expect, it } from "bun:test";
import { CHAINS } from "@/chains";
import type { ChainConfig } from "@/chains/types";
import { allV2Venues } from "@/pools/v2/protocols/registry";
import { allV3Venues } from "@/pools/v3/protocols/registry";
import { allV4Venues } from "@/pools/v4/protocols/registry";
import { createRpcPool } from "../pool";

/**
 * Re-verifies every `deployBlock` in the registry against the chain: code AT the block, none one
 * block earlier. `find-deploy-blocks` produces the numbers; this proves what was pasted, and
 * keeps proving it when a deployment is added by hand.
 *
 * A `deployBlock` that is too LATE is the dangerous direction — discovery would start after the
 * first pairs were created and nothing downstream could notice — and it is exactly what the
 * "no code one block earlier" half catches.
 *
 * Gate: TRACKER_LIVE=1. Deployments on a chain with no `ChainConfig` yet, and those older than a
 * chain's state history (two on ARBITRUM, from before Nitro), are reported as skipped, not silently
 * ignored.
 */

const LIVE = process.env.TRACKER_LIVE === "1";
const maybe = LIVE ? describe : describe.skip;

const deployments = [
  ...allV2Venues().map((v) => ({
    label: `v2 ${v.protocol.id}/${v.deployment.chain} factory`,
    chain: v.deployment.chain,
    address: v.deployment.factory,
    deployBlock: v.deployment.deployBlock,
  })),
  ...allV3Venues().map((v) => ({
    label: `v3 ${v.protocol.id}/${v.deployment.chain} factory`,
    chain: v.deployment.chain,
    address: v.deployment.factory,
    deployBlock: v.deployment.deployBlock,
  })),
  ...allV4Venues().map((v) => ({
    label: `v4 ${v.protocol.id}/${v.deployment.chain} poolManager`,
    chain: v.deployment.chain,
    address: v.deployment.poolManager,
    deployBlock: v.deployment.deployBlock,
  })),
];

maybe("deployBlock — live", () => {
  for (const deployment of deployments) {
    const config = (CHAINS as Record<string, ChainConfig | undefined>)[deployment.chain];
    if (!config) {
      it.skip(`${deployment.label}: no chain config yet`, () => {});
      continue;
    }
    // the check reads code one block before the deploy block, which must be a block with state
    if (config.stateHistoryFromBlock !== undefined && deployment.deployBlock <= config.stateHistoryFromBlock) {
      it.skip(`${deployment.label}: deployed before block ${config.stateHistoryFromBlock}, where no node holds state`, () => {});
      continue;
    }

    it(`${deployment.label} was deployed in block ${deployment.deployBlock}`, async () => {
      const pool = createRpcPool({ config });
      const codeAt = (blockNumber: bigint) =>
        pool.use({ role: "state", needsArchive: true }, (client) =>
          client.getCode({ address: deployment.address, blockNumber })
        );

      expect(await codeAt(deployment.deployBlock)).toBeDefined();
      expect(await codeAt(deployment.deployBlock - 1n)).toBeUndefined();
    }, 30_000);
  }
});
