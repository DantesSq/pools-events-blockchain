import type { WirePoolBan } from "@/redis/contract";
import type { NormalizedChain } from "@/types/chains";
import type { TrackerDb } from "../open";

interface RawRow {
  stream: string;
  pool_id: string;
  token: string;
  reason: string;
  block: number;
  note: string | null;
}

export function listPoolBans(db: TrackerDb, chain: NormalizedChain): WirePoolBan[] {
  return db
    .query<RawRow, [string]>("SELECT stream, pool_id, token, reason, block, note FROM pool_bans WHERE chain = ? ORDER BY stream, pool_id")
    .all(chain)
    .map((row) => ({
      stream: row.stream,
      id: row.pool_id,
      token: row.token,
      reason: row.reason as WirePoolBan["reason"],
      block: row.block,
      ...(row.note !== null && { note: row.note }),
    }));
}

/** Makes the chain's bans exactly `bans`, in one transaction; a ban that stays keeps its `first_seen`. */
export function replacePoolBans(db: TrackerDb, chain: NormalizedChain, bans: readonly WirePoolBan[], now: number): void {
  db.transaction(() => {
    const listed = new Set(bans.map(({ stream, id }) => `${stream}:${id}`));
    const remove = db.query("DELETE FROM pool_bans WHERE chain = ? AND stream = ? AND pool_id = ?");
    for (const { stream, id } of listPoolBans(db, chain)) {
      if (!listed.has(`${stream}:${id}`)) remove.run(chain, stream, id);
    }
    const upsert = db.query(
      "INSERT INTO pool_bans (chain, stream, pool_id, token, reason, block, note, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (chain, stream, pool_id) DO UPDATE SET token = excluded.token, reason = excluded.reason, block = excluded.block, note = excluded.note"
    );
    for (const ban of bans) upsert.run(chain, ban.stream, ban.id, ban.token, ban.reason, ban.block, ban.note ?? null, now);
  })();
}
