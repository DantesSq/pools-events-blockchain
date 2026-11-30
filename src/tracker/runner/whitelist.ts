import type { ChainConfig } from "@/chains/types";
import { BINANCE_SOURCE } from "@/sources/binance";
import { CexTokenSource } from "@/sources/cex";
import { cexRedisUrl } from "@/sources/cex/read";
import { createManualSource, manualTokenFile } from "@/sources/manual";
import { CEX_SOURCE_ID, type TokenSource } from "@/sources/types";
import type { TrackerDb } from "../db/open";
import { listWhitelistRows } from "../db/repositories/whitelist";
import { defaultWhitelistConfig } from "../whitelist/config";
import { createWhitelistManager, type WhitelistManager } from "../whitelist/manager";

/**
 * Every source is applied before the first step, so a new database never starts tracking an empty
 * set. `cexTargets` adds the tokens of the CEX project's exchanges, `binanceTargets` Binance's
 * list, for a test run without that project; a source not asked for is not enabled, and rows it
 * stored on an earlier run are ignored.
 *
 * The CEX tokens are what a production run is for, so it refuses to start without any: with none
 * read and none stored it would follow the manual list's few pools and look healthy. Stored ones
 * are good enough to go on with, as listings change slowly and the next refresh tries again.
 */
export async function startWhitelist(db: TrackerDb, config: ChainConfig, options: { cexTargets: boolean; binanceTargets: boolean }): Promise<WhitelistManager> {
  const settings = defaultWhitelistConfig(config);
  const sources: TokenSource[] = [createManualSource({ filePath: manualTokenFile(config.chain) })];
  if (options.cexTargets) sources.push(new CexTokenSource(cexRedisUrl()));
  if (options.binanceTargets) sources.push(BINANCE_SOURCE);
  for (const { id } of sources) settings.sources[id] ??= { enabled: true };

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
