import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { TrackerDb } from "../open";
import type { TokenEntry, TokenRole } from "@/sources/types";

/**
 * Persistence for `whitelist_entries` — one row per token PER SOURCE, so provenance survives and a
 * token stays whitelisted while any source still lists it.
 *
 * This file stores and applies; it does not decide. Whether a refresh is trustworthy enough to
 * apply at all (failed, empty, malformed, mass removal) is the manager's call and happens before
 * `applySourceRefresh` is reached.
 */

export interface WhitelistRow {
  chain: NormalizedChain;
  address: Address;
  source: string;
  role: TokenRole;
  firstSeen: number;
  lastSeen: number;
  /** first successful refresh that did not list it; null while listed */
  absentSince: number | null;
  active: boolean;
  meta: unknown;
}

interface RawRow {
  chain: NormalizedChain;
  address: Address;
  source: string;
  role: TokenRole;
  first_seen: number;
  last_seen: number;
  absent_since: number | null;
  active: number;
  meta: string | null;
}

const toRow = (raw: RawRow): WhitelistRow => ({
  chain: raw.chain,
  address: raw.address,
  source: raw.source,
  role: raw.role,
  firstSeen: raw.first_seen,
  lastSeen: raw.last_seen,
  absentSince: raw.absent_since,
  active: raw.active === 1,
  meta: raw.meta === null ? undefined : JSON.parse(raw.meta),
});

export function listWhitelistRows(
  db: TrackerDb,
  chain: NormalizedChain,
  source?: string
): WhitelistRow[] {
  const rows =
    source === undefined
      ? db
          .query<RawRow, [string]>(
            "SELECT * FROM whitelist_entries WHERE chain = ? ORDER BY address, source"
          )
          .all(chain)
      : db
          .query<RawRow, [string, string]>(
            "SELECT * FROM whitelist_entries WHERE chain = ? AND source = ? ORDER BY address"
          )
          .all(chain, source);
  return rows.map(toRow);
}

export interface SourceRefresh {
  chain: NormalizedChain;
  source: string;
  /** the source's FULL current set FOR THIS CHAIN, already validated and deduplicated by the manager */
  entries: readonly TokenEntry[];
  now: number;
  gracePeriodMs: number;
}

/**
 * Applies one source's full set, atomically.
 *
 *  - listed              → upsert, `last_seen = now`, `absent_since = NULL`, active
 *  - missing, first time → `absent_since = now`, STILL ACTIVE
 *  - missing, grace over → inactive
 *
 * Deactivation happens ONLY here, i.e. only inside a successful refresh that still does not list
 * the token. Wall-clock time alone never demotes anything, so a source that is down for a week
 * leaves its last known good set exactly in place.
 */
export function applySourceRefresh(db: TrackerDb, refresh: SourceRefresh): void {
  const { chain, source, entries, now, gracePeriodMs } = refresh;

  db.transaction(() => {
    const existing = new Map(listWhitelistRows(db, chain, source).map((row) => [row.address, row]));
    const listed = new Set<Address>();

    const insert = db.query(
      "INSERT INTO whitelist_entries " +
        "(chain, address, source, role, first_seen, last_seen, absent_since, active, meta) " +
        "VALUES (?, ?, ?, ?, ?, ?, NULL, 1, ?)"
    );
    const relist = db.query(
      "UPDATE whitelist_entries SET role = ?, last_seen = ?, absent_since = NULL, active = 1, meta = ? " +
        "WHERE chain = ? AND address = ? AND source = ?"
    );
    const markAbsent = db.query(
      "UPDATE whitelist_entries SET absent_since = ?, active = ? " +
        "WHERE chain = ? AND address = ? AND source = ?"
    );

    for (const entry of entries) {
      listed.add(entry.address);
      const meta = entry.meta === undefined ? null : JSON.stringify(entry.meta);
      if (existing.has(entry.address)) {
        relist.run(entry.role, now, meta, chain, entry.address, source);
      } else {
        insert.run(chain, entry.address, source, entry.role, now, now, meta);
      }
    }

    for (const row of existing.values()) {
      if (listed.has(row.address) || !row.active) continue;
      const absentSince = row.absentSince ?? now;
      const graceOver = now - absentSince >= gracePeriodMs;
      markAbsent.run(absentSince, graceOver ? 0 : 1, chain, row.address, source);
    }
  })();
}
