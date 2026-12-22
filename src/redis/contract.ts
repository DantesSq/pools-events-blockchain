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
 *
 * The BAN LIST (`bansKey`) is the one key a consumer writes and the tracker reads: tokens and pools
 * nobody can trade, whoever sends, for a reason no record shows. One writer per chain, which writes
 * the whole list every time. A missing key is no news, not an empty list: to lift every ban, write
 * empty arrays. A banned token leaves the token table and a banned pool its stream, as any pool the
 * tracker stops following does; a ban on a hub is ignored.
 */

export const PREFIX = "dex:v3";
/** also the format of every value; a reader must refuse another */
export const CONTRACT_VERSION = 1;
export const HEAD_TTL_MS = 60_000;

/** `v2`, `v3`, `algebra` or `v4:<PoolManager>`, lowercase */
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
/** a consumer's to write: the tracker reads it and never deletes it, a new epoch included */
export const bansKey = (chain: string) => `${PREFIX}:bans:${chain}`;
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

/**
 * A pool of a Solidly fork (Aerodrome's v2), in the `v2` stream beside the `v2` records. It is a
 * family of its own because neither of its curves is Uniswap's to the wei, so a reader that knows
 * only `v2` must not price it: such a reader's `parsePool` answers null for this family.
 */
export type WireSolidlyPool = WirePoolBase & {
  family: "solidly";
  factory: string;
  reserve0: string;
  reserve1: string;
  /** false: `x·y=k`, the fee taken off the input first; true: `x³y+y³x=k`. Fixed when the pool was made. */
  stable: boolean;
  /**
   * Bips of the input. The factory's to set and read from it about once a minute, so a change shows
   * up to that late; it rewrites the record without moving `block`.
   */
  feeBps: number;
};

/**
 * A pool of a classic Solidly v1 fork (Ramses V2 on Arbitrum), in the `v2` stream beside `v2` and
 * `solidly`. Separate family from `solidly` (Aerodrome / Velodrome v2) because Solidly v1's
 * `_get_y` Newton solver stops at `|y - yPrev| <= 1` and diverges from Aerodrome's on live pools.
 */
export type WireSolidlyV1Pool = WirePoolBase & {
  family: "solidly-v1";
  factory: string;
  reserve0: string;
  reserve1: string;
  stable: boolean;
  /** Bips of the input (out of 10,000), polled from `factory.pairFee(pair)` about once a minute. */
  feeBps: number;
};

/**
 * A Camelot V2 pool, in the `v2` stream. Uses a 100,000 fee denominator (0.1 bps precision) with
 * directional fees (`fee0` for token0 input, `fee1` for token1 input), fused `x·y=k` when
 * `stable === false`, and classic Solidly v1 `x³y+y³x=k` when `stable === true`.
 */
export type WireCamelotPool = WirePoolBase & {
  family: "camelot";
  factory: string;
  reserve0: string;
  reserve1: string;
  stable: boolean;
  /** `token0FeePercent` out of 100,000 (applied when selling token0) */
  fee0: number;
  /** `token1FeePercent` out of 100,000 (applied when selling token1) */
  fee1: number;
};

/**
 * An Algebra CLMM pool (Algebra 1.9 such as Camelot V3 / QuickSwap V3, or Algebra Integral such as
 * Camelot V4), in the `algebra` stream. Unlike Uniswap V3, fees are dynamic and directional
 * (`feeZto` for token0→token1, `feeOtz` for token1→token0), and tick traversal depends on the
 * engine variant (`tickStepMode`: `"raw-bitmap"` for Algebra 1.9, `"linked-list"` for Integral).
 */
export type WireAlgebraPool = WirePoolBase & WireTicks & {
  family: "algebra";
  factory: string;
  /** hundredths of a bip when selling token0 (zeroForOne) */
  feeZto: number;
  /** hundredths of a bip when selling token1 (oneForZero) */
  feeOtz: number;
  /** how the pool steps between ticks: compressed words (v1.8), raw 256-tick words (v1.9), or linked list (Integral) */
  tickStepMode: "compressed" | "raw-bitmap" | "linked-list";
};

export type WirePool = WireV2Pool | WireSolidlyPool | WireSolidlyV1Pool | WireCamelotPool | WireV3Pool | WireV4Pool | WireAlgebraPool;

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

/** every transfer of the token reverts, whoever sends it */
export const TOKEN_BAN_REASONS = ["refuses-transfers"] as const;
export type TokenBanReason = (typeof TOKEN_BAN_REASONS)[number];
/** `token` refuses transfers to or from the pool's own address, as a blacklist does */
export const POOL_BAN_REASONS = ["token-refuses-pool"] as const;
export type PoolBanReason = (typeof POOL_BAN_REASONS)[number];
/** a longer list is a writer gone wrong, and is refused whole */
export const MAX_TOKEN_BANS = 100;
export const MAX_POOL_BANS = 1_000;

export type WireTokenBan = {
  /** lowercase; never the native currency */
  address: string;
  reason: TokenBanReason;
  /** the block the writer checked this at */
  block: number;
  /** the evidence, in the writer's words */
  note?: string;
};

export type WirePoolBan = {
  stream: StreamId;
  /** as in `poolKey` */
  id: string;
  /** lowercase: the token of the pool that refuses */
  token: string;
  reason: PoolBanReason;
  block: number;
  note?: string;
};

/** `complete` is the writer's word that these are all its bans, not the ones that changed */
export type WireBanList = { v: number; complete: true; tokens: WireTokenBan[]; pools: WirePoolBan[] };

export type WireChange =
  | { v: number; epoch: number; seq: number; kind: "reset" }
  | { v: number; epoch: number; seq: number; kind: "step"; stream: StreamId; block: number; changed: string[]; removed: string[] };

/** Each parser answers null for a missing value, a foreign version or anything malformed. */
export function parsePool(json: string | null): WirePool | null {
  const value = parseVersioned(json);
  if (!value || typeof value.stream !== "string" || typeof value.id !== "string") return null;
  if (!isToken(value.token0) || !isToken(value.token1) || typeof value.block !== "number") return null;
  if (value.family === "v2" || value.family === "solidly" || value.family === "solidly-v1") {
    if (!isDecimal(value.reserve0) || !isDecimal(value.reserve1) || typeof value.feeBps !== "number") return null;
    if (value.family === "v2") return value as WireV2Pool;
    return typeof value.stable === "boolean" ? (value as WireSolidlyPool | WireSolidlyV1Pool) : null;
  }
  if (value.family === "camelot") {
    if (!isDecimal(value.reserve0) || !isDecimal(value.reserve1) || typeof value.stable !== "boolean") return null;
    return typeof value.fee0 === "number" && typeof value.fee1 === "number" ? (value as WireCamelotPool) : null;
  }
  if (value.family !== "v3" && value.family !== "v4" && value.family !== "algebra") return null;
  if (!isDecimal(value.sqrtPriceX96) || !isDecimal(value.liquidity) || typeof value.tick !== "number" || typeof value.tickSpacing !== "number") return null;
  if (!Array.isArray(value.ticks) || typeof value.band?.lower !== "number" || typeof value.band?.upper !== "number") return null;
  if (value.family === "v3") return typeof value.fee === "number" ? (value as WireV3Pool) : null;
  if (value.family === "algebra") {
    return typeof value.feeZto === "number" && typeof value.feeOtz === "number" &&
      (value.tickStepMode === "compressed" || value.tickStepMode === "raw-bitmap" || value.tickStepMode === "linked-list")
      ? (value as WireAlgebraPool) : null;
  }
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

/**
 * The list, or why it is refused, in words its writer can act on: a writer checks its own value with
 * this before it writes. One bad entry refuses the list, as for the token table.
 */
export function parseBanList(json: string | null): { list: WireBanList } | { problem: string } {
  const value = parseVersioned(json);
  if (!value) return { problem: "no value, not JSON, or another contract version" };
  if (value.complete !== true) return { problem: "`complete` is not true" };
  if (!Array.isArray(value.tokens) || !Array.isArray(value.pools)) return { problem: "`tokens` and `pools` must both be arrays" };
  if (value.tokens.length > MAX_TOKEN_BANS) return { problem: `${value.tokens.length} token bans, more than ${MAX_TOKEN_BANS}` };
  if (value.pools.length > MAX_POOL_BANS) return { problem: `${value.pools.length} pool bans, more than ${MAX_POOL_BANS}` };
  const seen = new Set<string>();
  for (const ban of value.tokens) {
    const problem = tokenBanProblem(ban) ?? repeatProblem(seen, ban.address);
    if (problem) return { problem };
  }
  for (const ban of value.pools) {
    const problem = poolBanProblem(ban) ?? repeatProblem(seen, `${ban.stream}:${ban.id}`);
    if (problem) return { problem };
  }
  return { list: value as WireBanList };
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

const LOWERCASE_ADDRESS = /^0x[0-9a-f]{40}$/;
const V4_STREAM = /^v4:0x[0-9a-f]{40}$/;
const V4_POOL_ID = /^0x[0-9a-f]{64}$/;
const NATIVE_CURRENCY = "0x0000000000000000000000000000000000000000";

function tokenBanProblem(value: unknown): string | null {
  const ban = value as Partial<WireTokenBan> | null | undefined;
  if (typeof ban?.address !== "string" || !LOWERCASE_ADDRESS.test(ban.address)) return `a token ban without a lowercase address: ${shown(value)}`;
  if (ban.address === NATIVE_CURRENCY) return "the native currency cannot be banned";
  if (!(TOKEN_BAN_REASONS as readonly unknown[]).includes(ban.reason)) return `token ${ban.address}: unknown reason ${shown(ban.reason)}`;
  return evidenceProblem(ban, `token ${ban.address}`);
}

function poolBanProblem(value: unknown): string | null {
  const ban = value as Partial<WirePoolBan> | null | undefined;
  if (typeof ban?.stream !== "string" || typeof ban.id !== "string") return `a pool ban without a stream and an id: ${shown(value)}`;
  const idOfStream = ban.stream === "v2" || ban.stream === "v3" || ban.stream === "algebra" ? LOWERCASE_ADDRESS : V4_STREAM.test(ban.stream) ? V4_POOL_ID : null;
  if (!idOfStream) return `pool ${ban.id}: unknown stream ${ban.stream}`;
  if (!idOfStream.test(ban.id)) return `not a lowercase pool id of ${ban.stream}: ${ban.id}`;
  if (typeof ban.token !== "string" || !LOWERCASE_ADDRESS.test(ban.token) || ban.token === NATIVE_CURRENCY) return `pool ${ban.id}: no lowercase token that refuses it`;
  if (!(POOL_BAN_REASONS as readonly unknown[]).includes(ban.reason)) return `pool ${ban.id}: unknown reason ${shown(ban.reason)}`;
  return evidenceProblem(ban, `pool ${ban.id}`);
}

function evidenceProblem(ban: { block?: unknown; note?: unknown }, name: string): string | null {
  if (!Number.isSafeInteger(ban.block) || (ban.block as number) < 0) return `${name}: \`block\` is not a block number`;
  return ban.note === undefined || typeof ban.note === "string" ? null : `${name}: \`note\` is not text`;
}

function repeatProblem(seen: Set<string>, name: string): string | null {
  if (seen.has(name)) return `banned twice: ${name}`;
  seen.add(name);
  return null;
}

function shown(value: unknown): string {
  return String(JSON.stringify(value)).slice(0, 80);
}

function isDecimal(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
}
