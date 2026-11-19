import type { ChainConfig } from "@/chains/types";
import { BINANCE_SOURCE } from "@/sources/binance";
import { createManualSource, manualTokenFile } from "@/sources/manual";
import type { TokenSource } from "@/sources/types";
import type { TrackerDb } from "../db/open";
import { defaultWhitelistConfig } from "../whitelist/config";
import { createWhitelistManager, type WhitelistManager } from "../whitelist/manager";

/**
 * Every source is applied before the first step, so a new database never starts tracking an empty
 * set. `binanceTargets` adds Binance's listed tokens as targets for a test run; without it that
 * source is not enabled and rows it stored on an earlier run are ignored.
 */
export async function startWhitelist(db: TrackerDb, config: ChainConfig, options: { binanceTargets: boolean }): Promise<WhitelistManager> {
  const settings = defaultWhitelistConfig(config);
  const sources: TokenSource[] = [createManualSource({ filePath: manualTokenFile(config.chain) })];
  if (options.binanceTargets) {
    settings.sources[BINANCE_SOURCE.id] = { enabled: true };
    sources.push(BINANCE_SOURCE);
  }
  const manager = createWhitelistManager({ db, config: settings, sources });
  for (const source of sources) await manager.refresh(source.id);
  manager.start();
  return manager;
}
