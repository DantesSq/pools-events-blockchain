import type { Address } from "viem";
import type { PoolCounts } from "../cex-tokens-probe";
import type { Family } from "@/tracker/whitelist/connector-links";
import type { Candidates } from "./candidates";
import type { Gate, GateOutcome } from "./gates";
import type { HubLink, Route } from "./routes";

const TOP_ROUTES = 30;
const BUCKETS = [1_000, 10_000, 100_000];

export type ProbeReport = {
  chain: string;
  block: bigint;
  requests: number;
  hubs: number;
  targets: number;
  /** targets with a candidate whose hub pools pass the lowest floor: only their own hub pools were read */
  routed: readonly Address[];
  candidates: Candidates;
  read: number;
  unread: number;
  nativeUsd: number | undefined;
  hubLinks: ReadonlyMap<Address, HubLink>;
  /** candidates whose hub pools pass the lowest floor: only their target pools were read */
  probed: number;
  direct: ReadonlyMap<Address, number>;
  routes: readonly Route[];
  gates: readonly { gate: Gate; outcome: GateOutcome; added: PoolCounts }[];
  symbols: ReadonlyMap<Address, string | null>;
};

export function reportLines(report: ProbeReport): string[] {
  const { candidates, routed, direct, routes } = report;
  const best = new Map<Address, number>();
  for (const { target, depthUsd } of routes) best.set(target, Math.max(best.get(target) ?? 0, depthUsd));
  const lines = [
    `${report.chain} at block ${report.block}, ${report.requests} requests this run. Depth: what a pool pays out within 2% of its price, ` +
      `the smaller side, in USD; v3 and v4 across their ticks. Native currency at ${report.nativeUsd === undefined ? "no price" : usd(report.nativeUsd)}.`,
    `Whitelist: ${report.hubs} hubs, ${report.targets} targets. Candidates with a hub pool and a target pool: ${candidates.connectors.size}.`,
    `Pools          ${familyHeader()}`,
    `  target-hub   ${familyCounts(candidates.direct)}`,
    `  target-X     ${familyCounts(candidates.targetLinks)}`,
    `  X-hub        ${familyCounts(candidates.hubLinks)}`,
    `Read ${report.read} pools, ${report.unread} without a price. Candidates whose hub pools pass ${usd(BUCKETS[0]!)}: ${report.probed} of ${report.hubLinks.size}.`,
    "",
    `The ${routed.length} targets those candidates reach, by depth`,
    "                      none   <$1k  $1k-10k  $10k-100k  >=$100k",
    `  own hub pools     ${bucketCounts(routed.map((target) => direct.get(target) ?? 0))}`,
    `  best route        ${bucketCounts(routed.map((target) => best.get(target) ?? 0))}`,
    "",
    "Gate: hub pools at least `floor` deep, the K deepest routes per target. Helped: own pools below the floor, a route at or above it.",
    "   floor   K  connectors  targets  helped     +v2     +v3     +v4",
  ];
  for (const { gate, outcome, added } of report.gates) {
    lines.push(`${usd(gate.floorUsd).padStart(8)}  ${String(gate.perTarget).padStart(2)}  ${pad(outcome.connectors.size, 10)}  ${pad(outcome.targets, 7)}  ${pad(outcome.helped, 6)}  ` +
      `${pad(added.v2, 6)}  ${pad(added.v3, 6)}  ${pad(added.v4, 6)}`);
  }
  lines.push("", `The ${TOP_ROUTES} deepest routes`, "target        connector                                    route  target-X     X-hub  own pools");
  for (const route of [...routes].sort((a, b) => b.depthUsd - a.depthUsd).slice(0, TOP_ROUTES)) {
    lines.push(`${(report.symbols.get(route.target) ?? route.target.slice(0, 10)).slice(0, 12).padEnd(12)}  ${route.connector}  ${usd(route.depthUsd).padStart(7)}  ` +
      `${usd(route.targetLinkUsd).padStart(8)}  ${usd(route.hubLinkUsd).padStart(8)}  ${usd(direct.get(route.target) ?? 0).padStart(9)}`);
  }
  return lines;
}

function familyHeader(): string {
  return (["v2", "v3", "v4"] as const).map((family) => family.padStart(7)).join(" ");
}

function familyCounts(pools: readonly { family: Family }[]): string {
  return (["v2", "v3", "v4"] as const).map((family) => pad(pools.filter((pool) => pool.family === family).length, 7)).join(" ");
}

function bucketCounts(depths: readonly number[]): string {
  const counts = [depths.filter((depth) => depth === 0).length, ...BUCKETS.map((ceiling, index) =>
    depths.filter((depth) => depth > 0 && depth < ceiling && depth >= (BUCKETS[index - 1] ?? 0)).length), depths.filter((depth) => depth >= BUCKETS.at(-1)!).length];
  return counts.map((count, index) => pad(count, [4, 6, 8, 10, 8][index]!)).join(" ");
}

function pad(value: number, width: number): string {
  return String(value).padStart(width);
}

function usd(value: number): string {
  if (value >= 1e6) return `$${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `$${(value / 1e3).toFixed(1)}k`;
  return `$${Math.round(value)}`;
}
