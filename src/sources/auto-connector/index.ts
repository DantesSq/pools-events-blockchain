import type { ChainConfig } from "@/chains/types";
import type { TrackerDb } from "@/tracker/db/open";
import { connectorLinks } from "@/tracker/whitelist/connector-links";
import { createWhitelistManager, type WhitelistConfig } from "@/tracker/whitelist/manager";
import type { BanList } from "../bans";
import { AUTO_CONNECTOR_SOURCE_ID, type TokenEntry, type TokenSource } from "../types";

const TEN_MINUTES = 600_000;

/**
 * D59: every token one tracked pool from a target and one from a hub, as connectors, so the
 * tracker follows their routes; depth and trust are the consumer's to judge. Read from the
 * registry alone, without a request. `listed` enables the other sources only: the connectors are
 * worked out from their whitelist, never from this source's own entries, so a connector never
 * makes another. A pool of the ban list (D65) is no link, as the tracker would not follow it.
 */
export class AutoConnectorSource implements TokenSource {
  readonly id = AUTO_CONNECTOR_SOURCE_ID;
  readonly refreshMs = TEN_MINUTES;
  private readonly db: TrackerDb;
  private readonly config: ChainConfig;
  private readonly listed: WhitelistConfig;
  private readonly bans: Pick<BanList, "pools"> | undefined;
  private readonly registry: TrackerDb;
  private unsearched = "";

  /** `registry`: the registry's file on a chain with `separateRegistry` (D82); the whitelist stays in `db` */
  constructor(db: TrackerDb, config: ChainConfig, listed: WhitelistConfig, bans?: Pick<BanList, "pools">, registry: TrackerDb = db) {
    this.db = db;
    this.config = config;
    this.listed = listed;
    this.bans = bans;
    this.registry = registry;
  }

  async fetch(): Promise<TokenEntry[]> {
    const whitelist = createWhitelistManager({ db: this.db, config: this.listed, sources: [] }).effective();
    const { connectors, unsearched } = connectorLinks(this.registry, this.config, whitelist, this.bans);
    const left = unsearched.toSorted().join(", ");
    // said when the set changes, not at each refresh
    if (left !== this.unsearched) {
      console.warn(`[whitelist] connectors: ${unsearched.length} tokens on more than ${this.config.connectorMaxPoolsPerToken} pools are not searched${left && `: ${left}`}`);
    }
    this.unsearched = left;
    return [...connectors].map((address) => ({ chain: this.config.chain, address, role: "connector" }));
  }
}
