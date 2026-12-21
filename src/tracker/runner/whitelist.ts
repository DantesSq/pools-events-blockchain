import type { ChainConfig } from "@/chains/types";
import { AutoConnectorSource } from "@/sources/auto-connector";
import type { BanList } from "@/sources/bans";
import { BINANCE_SOURCE } from "@/sources/binance";
import { BridgeTokenSource } from "@/sources/bridges";
import { CexTokenSource } from "@/sources/cex";
import { cexRedisUrl } from "@/sources/cex/read";
import { createManualSource, manualTokenFile } from "@/sources/manual";
import { AUTO_CONNECTOR_SOURCE_ID, BANS_SOURCE_ID, CEX_SOURCE_ID, type TokenSource } from "@/sources/types";
import type { TrackerDb } from "../db/open";
import { listWhitelistRows } from "../db/repositories/whitelist";
import { defaultWhitelistConfig } from "../whitelist/config";
import { createWhitelistManager, type WhitelistManager } from "../whitelist/manager";

/**
 * Every source is applied before the first step, so a new database never starts tracking an empty
 * set. `cexTargets` adds the tokens of the CEX project's exchanges, `binanceTargets` Binance's
 * list, for a test run without that project, `bridgeTargets` the tokens its bridges carry (D67); a
 * source not asked for is not enabled, and rows it stored on an earlier run are ignored. `connectors` adds the tokens one pool from a target and
 * one from a hub (D59), worked out last, from the lists applied before them. `banList` denies the
 * tokens of the ban list (D65) and keeps its pools from making a connector; its first read may fail,
 * and the bans stored before then hold.
 *
 * The CEX tokens are what a production run is for, so it refuses to start without any: with none
 * read and none stored it would follow the manual list's few pools and look healthy. Stored ones
 * are good enough to go on with, as listings change slowly and the next refresh tries again. The
 * bridge tokens come on top of those, so a run goes on without them.
 */
export async function startWhitelist(db: TrackerDb, config: ChainConfig, options: { cexTargets: boolean; binanceTargets: boolean; bridgeTargets: boolean; connectors: boolean; banList?: BanList; registry?: TrackerDb }): Promise<WhitelistManager> {
  const settings = defaultWhitelistConfig(config);
  const sources: TokenSource[] = [createManualSource({ filePath: manualTokenFile(config.chain) })];
  if (options.cexTargets) sources.push(new CexTokenSource(cexRedisUrl()));
  if (options.binanceTargets) sources.push(BINANCE_SOURCE);
  if (options.bridgeTargets) sources.push(new BridgeTokenSource(cexRedisUrl()));
  if (options.banList) {
    sources.push(options.banList);
    // its writer lifts a ban by leaving it out, and all of them with an empty list: at once, and never held
    settings.sources[BANS_SOURCE_ID] = { enabled: true, massRemovalThreshold: 1, gracePeriodMs: 0, acceptsEmpty: true };
  }
  for (const { id } of sources) settings.sources[id] ??= { enabled: true };
  if (options.connectors) {
    // the copy of the settings includes the ban list, so a banned token makes no connector
    sources.push(new AutoConnectorSource(db, config, { ...settings, sources: { ...settings.sources } }, options.banList, options.registry));
    // derived from our own registry: a large drop follows a change of the target lists, not an outage
    settings.sources[AUTO_CONNECTOR_SOURCE_ID] = { enabled: true, massRemovalThreshold: 1 };
  }

  const manager = createWhitelistManager({ db, config: settings, sources });
  for (const source of sources) {
    const { status } = await manager.refresh(source.id);
    if (source.id !== CEX_SOURCE_ID || status === "applied") continue;
    const stored = listWhitelistRows(db, config.chain, CEX_SOURCE_ID).filter((row) => row.active).length;
    if (stored === 0) throw new Error(`No CEX tokens for ${config.chain}: the first read was ${status} and none are stored`);
    console.warn(`[whitelist] cex: the first read was ${status}, starting with the ${stored} tokens stored before`);
  }
  manager.start();
  return manager;
}
