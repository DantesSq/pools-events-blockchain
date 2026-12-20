import { mkdir, writeFile } from "node:fs/promises";
import { getChainConfig } from "@/chains";
import { allV2Venues } from "@/pools/v2/protocols/registry";
import { createEndpointClient } from "@/tracker/providers/endpoint-client";
import { createRateLimiter } from "@/tracker/providers/rate-limiter";
import {
  DEFAULT_MULTICALL_SIZES,
  DEFAULT_RANGES,
  probeEndpoint,
  toCapabilities,
  type EndpointReport,
  type ProbeSpec,
} from "@/tracker/providers/probe";

/**
 * Probes every RPC endpoint of a chain and prints (1) a readable report and (2) the `rpcs` array
 * ready to paste into `src/chains/<chain>.ts`.
 *
 *   bun --no-env-file src/tools/rpc-probe.ts ETH
 *   bun --no-env-file src/tools/rpc-probe.ts BASE --per-minute=40 https://one.example https://two.example
 *
 * URLs replace the chain's own list: a candidate is measured before it enters the config, where an
 * entry needs its `measured` values. `--per-minute` spaces each endpoint's requests, as a refusal
 * for the rate would end a ladder like a cap does; without it they follow one another at once.
 *
 * LIVE NETWORK. Read-only JSON-RPC, at most 50 requests per endpoint. Same tool for every
 * chain: the probe targets come from the chain's own registered v2 deployment, never from
 * constants in this file.
 */

const args = process.argv.slice(2);
const chainName = args.find((arg) => !arg.startsWith("--") && !arg.startsWith("http"));
const perMinute = Number(args.find((arg) => arg.startsWith("--per-minute="))?.split("=")[1] ?? Infinity);
if (!chainName || !(perMinute > 0)) {
  console.error("usage: bun --no-env-file src/tools/rpc-probe.ts <CHAIN> [--per-minute=<requests>] [<url> ...]");
  process.exit(1);
}
const config = getChainConfig(chainName);
const given = args.filter((arg) => arg.startsWith("http"));
const urls = given.length > 0 ? given : config.rpcs.map((rpc) => rpc.url);

function pacedClient(url: string) {
  const limiter = createRateLimiter({ requestsPerSecond: perMinute / 60 });
  return createEndpointClient(url, { instrument: (_method, send) => limiter.acquire().then(send) });
}

// The probe needs one busy emitter and one dense topic. Any registered univ2 fork provides both:
// its factory emits PairCreated (address-filtered shape) and its pairs emit Sync (topic-only).
const venue = allV2Venues().find(
  (v) => v.deployment.chain === config.chain && v.protocol.flavor === "univ2"
);
if (!venue) {
  console.error(`no univ2 deployment registered on ${config.chain} — nothing to probe logs against`);
  process.exit(1);
}

const spec: ProbeSpec = {
  chainId: config.chainId,
  emitter: venue.deployment.factory,
  sparseEvent: venue.protocol.events.pairCreated,
  denseEvent: venue.protocol.events.sync,
  ranges: DEFAULT_RANGES,
  multicall3: config.multicall3,
  multicallSizes: DEFAULT_MULTICALL_SIZES,
  stateHistoryFromBlock: config.stateHistoryFromBlock,
};

console.log(
  `probing ${urls.length} endpoints on ${config.chain} ` +
    `(logs against ${venue.protocol.id} v2 factory ${venue.deployment.factory})\n`
);

// Only the explicit two-action batch probe issues concurrent actions on an endpoint: they are one
// HTTP request, so that client is not paced.
const reports = await Promise.all(urls.map((url) => probeEndpoint(
  pacedClient(url),
  url,
  spec,
  createEndpointClient(url, { supportsBatch: true })
)));

const measuredAt = new Date().toISOString();
const reportPath = `data/rpc-probe.${config.chain}.${measuredAt.replace(/[:.]/g, "-")}.json`;
await mkdir("data", { recursive: true });
await writeFile(reportPath, JSON.stringify({ chain: config.chain, measuredAt, batchSize: 2, reports },
  (_key, value) => typeof value === "bigint" ? value.toString() : value, 2) + "\n");
console.log(`measurements: ${reportPath}`);

const describe = (r: EndpointReport): string[] => {
  if (!r.usable) return [`  UNUSABLE: ${r.fatal}`];
  const ladder = (name: string, l: EndpointReport["logsByAddress"]) =>
    `  ${name}: max range ${l.maxRange} (${l.logsAtMax} logs)` +
    (l.stoppedBy ? `\n      stopped by → ${l.stoppedBy.slice(0, 200)}` : "  [ladder exhausted]");
  return [
    `  head ${r.head}  latency ${r.latencyMs}ms`,
    `  batch (2 requests): ${r.supportsBatch ?? "unmeasured"}` +
      (r.batchError ? `  (${r.batchError.slice(0, 120)})` : ""),
    `  archive: ${r.archive}${r.archiveError ? `  (${r.archiveError.slice(0, 120)})` : ""}`,
    `  recent state (head-1000): ${r.recentState}` +
      (r.recentStateError ? `  (${r.recentStateError.slice(0, 120)})` : ""),
    `  getLogs by blockHash: ${r.supportsLogsByBlockHash}` +
      (r.logsByBlockHashError ? `  (${r.logsByBlockHashError.slice(0, 120)})` : ""),
    ladder("getLogs by address     ", r.logsByAddress),
    ladder("getLogs by sparse topic", r.logsBySparseTopic),
    ladder("getLogs by dense topic ", r.logsByDenseTopic),
    `  multicall getReserves  : max ${r.multicall.maxCalls} calls` +
      (r.multicall.stoppedBy ? `\n      stopped by → ${r.multicall.stoppedBy.slice(0, 200)}` : "  [ladder exhausted]"),
  ];
};

for (const report of reports) {
  console.log(report.url);
  console.log(describe(report).join("\n"));
  console.log();
}

const probedAt = measuredAt.slice(0, 10);
const roles = new Map(config.rpcs.map((rpc) => [rpc.url, rpc.roles]));

console.log("----- paste into the chain config -----");
console.log("rpcs: [");
for (const report of reports) {
  if (!report.usable) {
    console.log(`  // UNUSABLE ${probedAt}: ${report.url} — ${report.fatal?.slice(0, 100)}`);
    continue;
  }
  const entry = { url: report.url, roles: roles.get(report.url) ?? [], measured: toCapabilities(report, probedAt) };
  console.log(`  ${JSON.stringify(entry)},`);
}
console.log("],");
