import type { ChainConfig } from "@/chains/types";
import type { TrackerDb } from "@/tracker/db/open";
import { connectorLinks } from "@/tracker/whitelist/connector-links";
import { createWhitelistManager, type WhitelistConfig } from "@/tracker/whitelist/manager";
import { AUTO_CONNECTOR_SOURCE_ID, type TokenEntry, type TokenSource } from "../types";

const TEN_MINUTES = 600_000;

/**
 * D59: every token one tracked pool from a target and one from a hub, as connectors, so the
 * tracker follows their routes; depth and trust are the consumer's to judge. Read from the
 * registry alone, without a request. `listed` enables the other sources only: the connectors are
 * worked out from their whitelist, never from this source's own entries, so a connector never
 * makes another.
 */
export class AutoConnectorSource implements TokenSource {
  readonly id = AUTO_CONNECTOR_SOURCE_ID;
  readonly refreshMs = TEN_MINUTES;
  private readonly db: TrackerDb;
  private readonly config: ChainConfig;
  private readonly listed: WhitelistConfig;

  constructor(db: TrackerDb, config: ChainConfig, listed: WhitelistConfig) {
    this.db = db;
    this.config = config;
    this.listed = listed;
  }

  async fetch(): Promise<TokenEntry[]> {
    const whitelist = createWhitelistManager({ db: this.db, config: this.listed, sources: [] }).effective();
    const { connectors } = connectorLinks(this.db, this.config, whitelist);
    return [...connectors].map((address) => ({ chain: this.config.chain, address, role: "connector" }));
  }
}
