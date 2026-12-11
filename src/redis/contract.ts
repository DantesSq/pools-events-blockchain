/**
 * The `dex:v3` contract: what the tracker writes to Redis and what any other app may rely on. This
 * file imports nothing, so a consumer can copy it as it is.
 *
 * A STATE STREAM is `v2`, `v3` or `v4:<PoolManager>`: one log query, with one block it stands at.
 *
 * To read everything, in this order:
 *  1. the last id of the changes stream (`XREVRANGE key + - COUNT 1`, or `0-0` when it is empty);
 *  2. the epoch;
 *  3. every pool record (`SCAN MATCH poolMatch(chain)`, then `MGET`), the token table and every head
 *     record;
 *  4. `XREAD` from the id of step 1. For each `step` entry read the records of `changed` again and
 *     forget the pools of `removed`.
 * Read everything again when an entry's epoch is not the one of step 2, when its `seq` is not the
 * one after the last (the stream is trimmed, so a slow reader can miss entries), and on a `reset`.
 *
 * A record always replaces the one before it, whatever their blocks: a reorg takes a pool back to an
 * earlier block. A pool without a record cannot be priced now (no liquidity, being read again, or a
 * token of unknown decimals).
 *
 * FRESHNESS is the stream's, not the pool's: a pool's record changes only when the pool does. A
 * stream may be used while its head record exists and names the current epoch; it is written last,
 * after the stream's records, and it expires when the tracker stops refreshing it.
 *
 * The TOKEN TABLE is the tracker's whitelist. It belongs to the epoch and is written whole, before
 * the epoch's first head; read it again when its marker (`tokensRevKey`) names another `rev`. No
 * table, or one of another epoch, means the roles are not known yet, not that there are no hubs. For
 * up to one cycle after the whitelist changed, a pool may name a token the table does not list yet,
 * or no longer lists: such a token is unknown.
 */

export const PREFIX = "dex:v3";
/** also the format of every value; a reader must refuse another */
export const CONTRACT_VERSION = 1;
export const HEAD_TTL_MS = 60_000;

/** `v2`, `v3` or `v4:<PoolManager>`, lowercase */
export type StreamId = string;

export const epochKey = (chain: string) => `${PREFIX}:epoch:${chain}`;
export const changesKey = (chain: string) => `${PREFIX}:changes:${chain}`;
export const headKey = (chain: string, stream: StreamId) => `${PREFIX}:head:${chain}:${stream}`;
export const headMatch = (chain: string) => `${PREFIX}:head:${chain}:*`;
/** `id` is the pool's address, or the v4 pool id; a v4 id is unique only inside its PoolManager */
export const poolKey = (chain: string, stream: StreamId, id: string) => `${PREFIX}:pool:${chain}:${stream}:${id}`;
export const poolMatch = (chain: string) => `${PREFIX}:pool:${chain}:*`;
/** outside `head:` and `pool:`, so no scan of the streams or the pools meets them */
export const tokensKey = (chain: string) => `${PREFIX}:tokens:${chain}`;
export const tokensRevKey = (chain: string) => `${PREFIX}:tokens-rev:${chain}`;
/** the one field of a changes entry */
export const CHANGES_FIELD = "d";

export type WireToken = {
  /** lowercase; the zero address is the chain's native currency (v4 only) */
  address: string;
  decimals: number;
  /** for display only, as the token itself reports it */
  symbol: string | null;
};

type WirePoolBase = {
  v: number;
  chain: string;
  stream: StreamId;
  id: string;
  protocol: string;
  token0: WireToken;
  token1: WireToken;
  /** the block that last changed this record; not how fresh it is */
  block: number;
};

/** every amount that may pass 2^53 is a decimal string */
export type WireV2Pool = WirePoolBase & {
  family: "v2";
  factory: string;
  reserve0: string;
  reserve1: string;
  feeBps: number;
};

type WireTicks = {
  sqrtPriceX96: string;
  tick: number;
  /** in range at `tick` */
  liquidity: string;
  tickSpacing: number;
  /** a tick outside these bounds is UNKNOWN, not empty: a walk that reaches one has no answer */
  band: { lower: number; upper: number };
  /** the band's initialized ticks, ascending: `[tick, liquidityNet]` */
  ticks: [number, string][];
};

export type WireV3Pool = WirePoolBase & WireTicks & {
  family: "v3";
  factory: string;
  /** hundredths of a bip */
  fee: number;
};

export type WireV4Pool = WirePoolBase & WireTicks & {
  family: "v4";
  poolManager: string;
  /**
   * lowercase, part of the pool key; the zero address when there are none. Tracked hooks leave the
   * swap math to the pool, but run code beside it, so a swap through them may still be refused.
   */
  hooks: string;
  /** hundredths of a bip */
  lpFee: number;
  /** raw: bits 0-11 for token0 in, bits 12-23 for token1 in */
  protocolFee: number;
};

export type WirePool = WireV2Pool | WireV3Pool | WireV4Pool;

export type WireEpoch = { v: number; epoch: number; startedAt: number };

export type WireHead = {
  v: number;
  epoch: number;
  stream: StreamId;
  /** every record of the stream is as of this block */
  block: number;
  hash: string;
  /** the block's own time, unix seconds; null when the node did not say */
  blockTime: number | null;
  /** when this was written, unix milliseconds */
  publishedAt: number;
  /** records the stream has */
  pools: number;
};

/**
 * A hub is a quote asset picked by hand. A target is listed by a CEX or by hand. A connector is any
 * other token with a pool to a target and one to a hub: nothing vouches for it.
 */
export const WIRE_TOKEN_ROLES = ["hub", "target", "connector"] as const;
export type WireTokenRole = (typeof WIRE_TOKEN_ROLES)[number];

export type WireListedToken = {
  /** lowercase */
  address: string;
  role: WireTokenRole;
  /** meant to be a dollar; whether it trades at one now is the reader's to check */
  stablecoin: boolean;
  /** on the native currency (the zero address) only: the wrapped token it stands for */
  aliasOf: string | null;
};

/** `rev` counts the tables of one epoch, from 1; `tokens` are in address order */
export type WireTokenTable = { v: number; epoch: number; rev: number; tokens: WireListedToken[] };

/** written with the table, in one transaction, and small enough to read with the heads */
export type WireTokenTableRev = { v: number; epoch: number; rev: number };

export type WireChange =
  | { v: number; epoch: number; seq: number; kind: "reset" }
  | { v: number; epoch: number; seq: number; kind: "step"; stream: StreamId; block: number; changed: string[]; removed: string[] };

/** Each parser answers null for a missing value, a foreign version or anything malformed. */
export function parsePool(json: string | null): WirePool | null {
  const value = parseVersioned(json);
  if (!value || typeof value.stream !== "string" || typeof value.id !== "string") return null;
  if (!isToken(value.token0) || !isToken(value.token1) || typeof value.block !== "number") return null;
  if (value.family === "v2") {
    return isDecimal(value.reserve0) && isDecimal(value.reserve1) && typeof value.feeBps === "number" ? (value as WireV2Pool) : null;
  }
  if (value.family !== "v3" && value.family !== "v4") return null;
  if (!isDecimal(value.sqrtPriceX96) || !isDecimal(value.liquidity) || typeof value.tick !== "number" || typeof value.tickSpacing !== "number") return null;
  if (!Array.isArray(value.ticks) || typeof value.band?.lower !== "number" || typeof value.band?.upper !== "number") return null;
  if (value.family === "v3") return typeof value.fee === "number" ? (value as WireV3Pool) : null;
  return typeof value.lpFee === "number" && typeof value.protocolFee === "number" && typeof value.hooks === "string" ? (value as WireV4Pool) : null;
}

export function parseEpoch(json: string | null): WireEpoch | null {
  const value = parseVersioned(json);
  return typeof value?.epoch === "number" ? (value as WireEpoch) : null;
}

export function parseHead(json: string | null): WireHead | null {
  const value = parseVersioned(json);
  return typeof value?.epoch === "number" && typeof value.stream === "string" && typeof value.block === "number" &&
    typeof value.publishedAt === "number" ? (value as WireHead) : null;
}

export function parseChange(json: string | null): WireChange | null {
  const value = parseVersioned(json);
  if (typeof value?.epoch !== "number" || typeof value.seq !== "number") return null;
  if (value.kind === "reset") return value as WireChange;
  return value.kind === "step" && typeof value.stream === "string" && Array.isArray(value.changed) && Array.isArray(value.removed)
    ? (value as WireChange) : null;
}

/** One bad entry refuses the table: a payload that changed its shape is not trusted about the rest. */
export function parseTokenTable(json: string | null): WireTokenTable | null {
  const value = parseVersioned(json);
  if (typeof value?.epoch !== "number" || typeof value.rev !== "number" || !Array.isArray(value.tokens)) return null;
  return value.tokens.every(isListedToken) ? (value as WireTokenTable) : null;
}

export function parseTokenTableRev(json: string | null): WireTokenTableRev | null {
  const value = parseVersioned(json);
  return typeof value?.epoch === "number" && typeof value.rev === "number" ? (value as WireTokenTableRev) : null;
}

/** `any`: the parsers above decide what the value is */
function parseVersioned(json: string | null): any {
  if (json === null) return null;
  try {
    const value = JSON.parse(json);
    return value !== null && typeof value === "object" && value.v === CONTRACT_VERSION ? value : null;
  } catch {
    return null;
  }
}

function isToken(value: unknown): value is WireToken {
  const token = value as Partial<WireToken> | null | undefined;
  return typeof token?.address === "string" && typeof token.decimals === "number";
}

function isListedToken(value: unknown): value is WireListedToken {
  const token = value as Partial<WireListedToken> | null | undefined;
  return typeof token?.address === "string" && (WIRE_TOKEN_ROLES as readonly unknown[]).includes(token.role) &&
    typeof token.stablecoin === "boolean" && (token.aliasOf === null || typeof token.aliasOf === "string");
}

function isDecimal(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
}
