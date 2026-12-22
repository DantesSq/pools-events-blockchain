import type { Address } from "viem";
import { getChainConfig } from "@/chains";
import type { ChainConfig } from "@/chains/types";
import { cexTokenEntries, parseCexTokens, type CexTokens } from "@/sources/cex/parse";
import { cexRedisUrl, readCexChainRows } from "@/sources/cex/read";
import { createManualSource, manualTokenFile } from "@/sources/manual";
import { BINANCE_SOURCE_ID, CEX_SOURCE_ID, type TokenEntry } from "@/sources/types";
import { migrate } from "@/tracker/db/migrate";
import { openTrackerDb, type TrackerDb } from "@/tracker/db/open";
import { registryDbPath, trackerDbPath } from "@/tracker/db/paths";
import { listPoolsByTokens } from "@/tracker/db/repositories/pools";
import { stateFamilies } from "@/tracker/runner/state-families";
import { selectAlgebraEligible } from "@/tracker/algebra/selection";
import { selectEligible, trackedTokens } from "@/tracker/v2/selection";
import { selectV3Eligible } from "@/tracker/v3/selection";
import { selectV4Eligible } from "@/tracker/v4/selection";
import { defaultWhitelistConfig } from "@/tracker/whitelist/config";
import { createWhitelistManager, type EffectiveWhitelist } from "@/tracker/whitelist/manager";

/**
 * What the CEX token source would make the tracker follow: cex's tokens on the chain, per venue and
 * by how many venues list them, and how many registry pools each choice selects, next to the set
 * the manual list and Binance select now.
 *
 *   bun --no-env-file src/tools/cex-tokens-probe.ts ETH
 *
 * LIVE but read-only: cex's Redis (`CEX_REDIS_URL`, by default the VPS's loopback),
 * data/<CHAIN>.db and, on a chain with `separateRegistry`, data/<CHAIN>.registry.db. Writes nothing.
 */
const usage = "usage: bun --no-env-file src/tools/cex-tokens-probe.ts <CHAIN>";
const VENUE_THRESHOLDS = [1, 2, 3, 4];
// a list that is refused throws with its outcome, so the manager's own lines would only repeat it in the table
const QUIET = { info() {}, warn() {}, error() {} };

export type PoolCounts = { v2: number; v3: number; v4: number; algebra?: number };

/** The pools of the registry a whitelist selects, by the tracker's own rules. */
export function countSelectedPools(db: TrackerDb, config: ChainConfig, whitelist: EffectiveWhitelist): PoolCounts {
  const { chain } = config;
  const families = stateFamilies(chain, { v4: true, v3: true, algebra: true });
  const v2Tokens = trackedTokens(whitelist);
  const v2 = selectEligible(listPoolsByTokens(db, { chain, family: "v2" }, v2Tokens), v2Tokens).size;
  const v3 = families.v3 ? selectV3Eligible(listPoolsByTokens(db, { chain, family: "v3" }, whitelist.tokens.keys()), whitelist, chain).size : 0;
  const v4Pools = families.v4.length > 0 ? listPoolsByTokens(db, { chain, family: "v4" }, whitelist.tokens.keys()) : [];
  // the registry holds lowercase addresses, the deployment a checksummed one
  const v4 = families.v4.reduce((sum, { poolManager }) => sum + selectV4Eligible(v4Pools, whitelist, poolManager.toLowerCase() as Address).size, 0);
  const algebra = families.algebra ? selectAlgebraEligible(listPoolsByTokens(db, { chain, family: "algebra" }, whitelist.tokens.keys()), whitelist, chain).size : 0;
  return algebra > 0 ? { v2, v3, v4, algebra } : { v2, v3, v4 };
}

/** The whitelist the tracker would build from these lists, by the real manager on a database of its own. */
export async function whitelistOf(config: ChainConfig, lists: ReadonlyMap<string, TokenEntry[]>): Promise<EffectiveWhitelist> {
  const db = openTrackerDb(":memory:");
  try {
    migrate(db);
    const settings = defaultWhitelistConfig(config);
    for (const id of lists.keys()) settings.sources[id] ??= { enabled: true };
    const sources = [...lists].map(([id, entries]) => ({ id, refreshMs: 0, fetch: async () => entries }));
    const manager = createWhitelistManager({ db, config: settings, sources, log: QUIET });
    for (const { id } of sources) {
      const outcome = await manager.refresh(id);
      if (outcome.status !== "applied") throw new Error(`The ${id} list was not applied: ${JSON.stringify(outcome)}`);
    }
    return manager.effective();
  } finally { db.close(); }
}

/** What the tracker follows from the lists its last run stored: the manual one and these sources. */
export function storedWhitelist(db: TrackerDb, config: ChainConfig, sources: readonly string[]): EffectiveWhitelist {
  const settings = defaultWhitelistConfig(config);
  for (const id of sources) settings.sources[id] = { enabled: true };
  return createWhitelistManager({ db, config: settings, sources: [] }).effective();
}

/** `registry`: the registry's file on a chain with `separateRegistry` (D82); the stored whitelist is in `db` */
export async function probe(db: TrackerDb, config: ChainConfig, cex: CexTokens, registry: TrackerDb = db): Promise<string[]> {
  const { chain } = config;
  const stored = storedWhitelist(db, config, [BINANCE_SOURCE_ID]);
  const manual = await createManualSource({ filePath: manualTokenFile(chain) }).fetch(chain);
  const inStored = cex.tokens.filter(({ address }) => stored.tokens.has(address)).length;

  const lines = [`${chain}: ${cex.tokens.length} tokens from ${cex.venues.size} venues, ${inStored} of them tracked today; ` +
    `${cex.retiredRows} rows of retired venues left out, ${cex.malformedRows} malformed`, ""];
  lines.push("venue        assets  tokens  no contract  bad address  last change");
  for (const [name, venue] of cex.venues) {
    lines.push(`${name.padEnd(12)} ${String(venue.assets).padStart(6)}  ${String(venue.tokens).padStart(6)}  ${String(venue.noContract).padStart(11)}  ` +
      `${String(venue.badAddress).padStart(11)}  ${new Date(venue.lastChangeAt).toISOString()}`);
  }
  lines.push("", "whitelist                        tokens      v2      v3      v4");
  lines.push(countLine("today (manual + Binance)", stored, countSelectedPools(registry, config, stored)));
  for (const least of VENUE_THRESHOLDS) {
    const tokens = cex.tokens.filter(({ venues }) => venues.length >= least);
    if (tokens.length === 0) continue;
    const whitelist = await whitelistOf(config, new Map([["manual", manual], [CEX_SOURCE_ID, cexTokenEntries(tokens, chain)]]));
    lines.push(countLine(`manual + cex, ${least}+ venues`, whitelist, countSelectedPools(registry, config, whitelist)));
  }
  return lines;
}

function countLine(label: string, whitelist: EffectiveWhitelist, pools: PoolCounts): string {
  const numbers = [whitelist.tokens.size, pools.v2, pools.v3, pools.v4].map((value) => String(value).padStart(6));
  return `${label.padEnd(32)} ${numbers.join("  ")}`;
}

async function main(args: string[]): Promise<number> {
  const [chain, ...rest] = args;
  if (!chain || rest.length > 0) throw new Error(usage);
  const config = getChainConfig(chain);
  const cex = parseCexTokens(await readCexChainRows(cexRedisUrl()), config.chain);
  const db = openTrackerDb(trackerDbPath(config.chain), { readonly: true });
  const registry = config.separateRegistry ? openTrackerDb(registryDbPath(config), { readonly: true }) : db;
  try {
    for (const line of await probe(db, config, cex, registry)) console.log(line);
  } finally {
    db.close();
    if (registry !== db) registry.close();
  }
  return 0;
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
