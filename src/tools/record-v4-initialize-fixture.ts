import { mkdirSync, writeFileSync } from "node:fs";
import { toHex } from "viem";
import { getChainConfig } from "@/chains";
import { DYNAMIC_FEE_FLAG, NATIVE_CURRENCY } from "@/pools/v4/core/abi";
import { decodeCreationLog } from "@/tracker/discovery/creation-logs";
import { discoveryDeployments } from "@/tracker/discovery/targets";
import { RangeLogSource } from "@/tracker/logs/source";
import { createEndpointClient } from "@/tracker/providers/endpoint-client";
import { RpcError } from "@/tracker/providers/errors";
import { createRpcPool } from "@/tracker/providers/pool";

/**
 * Records a handful of REAL `Initialize` logs from a chain's PoolManager — raw, exactly as
 * `eth_getLogs` returned them — covering the pool kinds the PoolId derivation must get right:
 *
 *   native     currency0 == address(0), no hook
 *   erc20      plain ERC20/ERC20, no hook
 *   hooked     hooks != address(0), static fee
 *   dynamic    fee == 0x800000
 *
 *   bun --no-env-file src/tools/record-v4-initialize-fixture.ts ETH
 *
 * LIVE: adaptive range pages from the deploy block to a confirmed pin, until one of each kind
 * is found, followed by a local fixture write. `topics[1]` of each log is
 * the PoolManager's own PoolId — the authoritative expected value for `deriveV4PoolId`.
 */

const chainName = process.argv[2];
if (!chainName) {
  console.error("usage: bun --no-env-file src/tools/record-v4-initialize-fixture.ts <CHAIN>");
  process.exit(1);
}

const config = getChainConfig(chainName);
const deployment = discoveryDeployments(config.chain).find((entry) => entry.target.family === "v4");

if (!deployment) {
  console.error(`no v4 deployment registered on ${config.chain}`);
  process.exit(1);
}

const MAX_REQUESTS = 80;

let sent = 0;

const pool = createRpcPool({
  config,
  createClient: (url, instrument, measured) => createEndpointClient(url, {
    supportsBatch: measured.supportsBatch === true,
    instrument: (method, send) => instrument(method, () => {
      if (sent >= MAX_REQUESTS) throw new RpcError("Fixture request budget exhausted", { method, knownKind: "execution" });
      sent++;
      return send();
    }),
  }),
});

const source = new RangeLogSource({ pool, config });
const head = await pool.use({ role: "head" }, (client) => client.getBlockNumber({ cacheTime: 0 }));
const toBlock = head - BigInt(config.discoveryConfirmations);

const wanted = ["native", "erc20", "hooked", "dynamic"] as const;
const found = new Map<(typeof wanted)[number], { topics: readonly string[]; data: string; blockNumber: string }>();

let next = deployment.deployBlock;
while (next <= toBlock) {
  const page = await source.page({
    streamId: `fixture:v4:${deployment.target.sourceAddress}`, shape: "address", address: deployment.target.sourceAddress,
    event: deployment.creationEvent.event, fromBlock: next, toBlock,
  });
  next = page.to + 1n;
  for (const log of page.logs) {
    const { token0, hooks, fee } = decodeCreationLog(deployment, log).record;
    const kind =
      fee === DYNAMIC_FEE_FLAG ? "dynamic"
      : hooks !== NATIVE_CURRENCY ? "hooked"
      : token0 === NATIVE_CURRENCY ? "native"
      : "erc20";
    if (!found.has(kind)) {
      found.set(kind, { topics: log.topics, data: log.data, blockNumber: toHex(log.blockNumber) });
    }
  }
  console.log(`blocks ${page.from}..${page.to}: ${page.logs.length} Initialize logs, have ${[...found.keys()].join(", ") || "none"}`);
  if (found.size === wanted.length) break;
}

const missing = wanted.filter((kind) => !found.has(kind));
if (missing.length > 0) {
  console.error(`\nnot found within ${MAX_REQUESTS} requests: ${missing.join(", ")} — nothing written`);
  process.exit(1);
}

const dir = "src/pools/v4/core/__fixtures__";
const file = `${dir}/initialize-logs.${config.chain}.json`;
mkdirSync(dir, { recursive: true });
writeFileSync(
  file,
  JSON.stringify(
    {
      recordedAt: new Date().toISOString(),
      chain: config.chain,
      poolManager: deployment.target.sourceAddress,
      logs: wanted.map((kind) => ({ kind, ...found.get(kind)! })),
    },
    null,
    2
  ) + "\n"
);
console.log(`\nwrote ${file}`);
