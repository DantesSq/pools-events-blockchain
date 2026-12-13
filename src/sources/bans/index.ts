import type { Address } from "viem";
import { bansKey, parseBanList, type StreamId, type WirePoolBan } from "@/redis/contract";
import type { TrackerDb } from "@/tracker/db/open";
import { listPoolBans, replacePoolBans } from "@/tracker/db/repositories/pool-bans";
import type { NormalizedChain } from "@/types/chains";
import { BANS_SOURCE_ID, type TokenEntry, type TokenSource } from "../types";

const ONE_MINUTE = 60_000;
const NO_POOLS: ReadonlySet<string> = new Set();

export type BanListRead = (chain: NormalizedChain) => Promise<string | null>;

/**
 * D65: the ban list a consumer keeps in the dex Redis. Its tokens are this source's `deny` entries;
 * its pools are held here for selection, and stored, so they stay out after a restart while the
 * list is missing. One read serves both, so the tokens and the pools follow the same list.
 *
 * The list is trusted, not checked against the chain. A missing or refused list throws, which leaves
 * everything as it was: only a list that reads well, an empty one included, changes anything.
 */
export class BanList implements TokenSource {
  readonly id = BANS_SOURCE_ID;
  readonly refreshMs = ONE_MINUTE;
  private readonly db: TrackerDb;
  private readonly chain: NormalizedChain;
  private readonly read: BanListRead;
  private readonly now: () => number;
  private readonly log: Pick<Console, "info">;
  private held: Map<StreamId, Set<string>>;
  private applied: string | undefined;
  private reported: string | undefined;

  constructor(options: { db: TrackerDb; chain: NormalizedChain; read: BanListRead; now?: () => number; log?: Pick<Console, "info"> }) {
    this.db = options.db;
    this.chain = options.chain;
    this.read = options.read;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? console;
    this.held = poolsByStream(listPoolBans(this.db, this.chain));
  }

  async fetch(): Promise<TokenEntry[]> {
    const json = await this.read(this.chain);
    if (json === null) throw new Error(`no ban list at ${bansKey(this.chain)}`);
    const parsed = parseBanList(json);
    if ("problem" in parsed) throw new Error(`ban list refused: ${parsed.problem}`);
    const { tokens, pools } = parsed.list;

    const text = JSON.stringify(pools);
    if (text !== this.applied) {
      replacePoolBans(this.db, this.chain, pools, this.now());
      this.held = poolsByStream(pools);
      this.applied = text;
    }
    const counts = `${tokens.length} banned tokens, ${pools.length} banned pools`;
    if (counts !== this.reported) this.log.info(`[bans] ${this.chain}: ${counts}`);
    this.reported = counts;

    return tokens.map(({ address, reason, block, note }) => ({
      chain: this.chain, address: address as Address, role: "deny", meta: { reason, block, ...(note !== undefined && { note }) },
    }));
  }

  /** The banned pool ids of one state stream, from memory: selection asks on every step. */
  pools(stream: StreamId): ReadonlySet<string> {
    return this.held.get(stream) ?? NO_POOLS;
  }
}

function poolsByStream(bans: readonly WirePoolBan[]): Map<StreamId, Set<string>> {
  const held = new Map<StreamId, Set<string>>();
  for (const { stream, id } of bans) {
    const ids = held.get(stream) ?? new Set<string>();
    ids.add(id);
    held.set(stream, ids);
  }
  return held;
}
