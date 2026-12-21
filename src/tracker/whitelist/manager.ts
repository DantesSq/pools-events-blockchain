import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import { NATIVE_CURRENCY } from "@/pools/v4/core/abi";
import type { TrackerDb } from "../db/open";
import { applySourceRefresh, listWhitelistRows } from "../db/repositories/whitelist";
import {
  AUTO_CONNECTOR_SOURCE_ID,
  BANS_SOURCE_ID,
  MANUAL_SOURCE_ID,
  TOKEN_ROLES,
  type TokenEntry,
  type TokenRole,
  type TokenSource,
} from "@/sources/types";

/**
 * Turns N independent token sources into ONE effective whitelist, and keeps it sane when a source
 * misbehaves.
 *
 * THE DATABASE IS THE WHITELIST. `effective()` reads rows and nothing else, so the tracker boots
 * with the last known good set even when every external API is down; sources only ever refresh it
 * in the background. Every rule below exists so that a bad refresh degrades to "nothing changed":
 *
 *  - failed (fetch threw), EMPTY, or MALFORMED  → nothing is applied (a source set to accept an
 *                                                 empty set aside: the ban list, which throws
 *                                                 when it has no answer)
 *  - would remove more than a configured share  → HELD, logged loudly, nothing is applied
 *  - token missing from a good refresh          → stays active through the grace period, and is
 *                                                 demoted only by a LATER good refresh
 *
 * ALL OR NOTHING per refresh. One malformed entry rejects the whole payload rather than being
 * skipped: a source that starts emitting garbage for some tokens is not trusted about the others,
 * and partial application would turn "skipped" entries into removals.
 */

export interface WhitelistConfig {
  chain: NormalizedChain;
  /** lowercase. When it is whitelisted, address(0) is too — v4 pools trade the native asset raw. */
  wrappedNative: Address;
  /** how long a token may be absent from a source before that source's entry is demoted */
  gracePeriodMs: number;
  /** 0..1 — a refresh removing MORE than this share of a source's active entries is held */
  massRemovalThreshold: number;
  /** a source that is not listed here is DISABLED; enabling one is a config change, not code */
  sources: Record<string, SourceSettings>;
}

export interface SourceSettings {
  enabled: boolean;
  massRemovalThreshold?: number;
  /** in place of the chain's: 0 drops an entry at the first good refresh that does not list it */
  gracePeriodMs?: number;
  /** only for a source whose `fetch` throws when it has no answer: its empty set then means "none" */
  acceptsEmpty?: boolean;
}

export interface EffectiveToken {
  address: Address;
  role: Exclude<TokenRole, "deny">;
  /** every enabled source that currently lists it */
  sources: string[];
  /** marked in the manual list; the v4 band rule reads it for hub pairs */
  stablecoin?: true;
  /** set on address(0) only: the wrapped native token it inherits its role from */
  aliasOf?: Address;
}

export interface EffectiveWhitelist {
  tokens: Map<Address, EffectiveToken>;
  /** kept separately because connector derivation must refuse these even though they are absent above */
  denied: Set<Address>;
}

export interface WhitelistChange {
  added: EffectiveToken[];
  removed: EffectiveToken[];
  roleChanged: { token: EffectiveToken; previous: EffectiveToken["role"] }[];
}

export type RefreshOutcome =
  | { status: "applied"; change: WhitelistChange | null }
  | { status: "failed"; error: unknown }
  | { status: "empty" }
  | { status: "malformed"; reason: string }
  | { status: "held"; removing: number; of: number }
  | { status: "disabled" }
  | { status: "stopped" };

export interface WhitelistManagerOptions {
  db: TrackerDb;
  config: WhitelistConfig;
  sources: readonly TokenSource[];
  now?: () => number;
  log?: Pick<Console, "info" | "warn" | "error">;
}

export interface WhitelistManager {
  effective(): EffectiveWhitelist;
  /** `force` applies a refresh the mass-removal guard would hold — the operator's override */
  refresh(sourceId: string, options?: { force?: boolean }): Promise<RefreshOutcome>;
  onChanged(listener: (change: WhitelistChange) => void): () => void;
  /** background refresh of every enabled source on its own `refreshMs`. Boot never awaits this. */
  start(): void;
  /** for good: a refresh still waiting on its source then applies nothing, as the database may be closed by the time it answers */
  stop(): void;
}

const LOWERCASE_ADDRESS = /^0x[0-9a-f]{40}$/;
const precedence = (role: TokenRole) => TOKEN_ROLES.indexOf(role);

/** Roles only THESE sources may assign. `target` is open to every source. */
const ROLE_AUTHORITY: Partial<Record<TokenRole, readonly string[]>> = {
  deny: [MANUAL_SOURCE_ID, BANS_SOURCE_ID],
  hub: [MANUAL_SOURCE_ID],
  connector: [AUTO_CONNECTOR_SOURCE_ID],
};

/** Own-chain entries, validated and deduplicated — or the reason the whole payload is rejected. */
function normalize(
  payload: unknown,
  chain: NormalizedChain,
  sourceId: string
): { entries: TokenEntry[] } | { reason: string } {
  if (!Array.isArray(payload)) return { reason: "payload is not an array" };

  const byAddress = new Map<Address, TokenEntry>();
  for (const raw of payload as unknown[]) {
    if (typeof raw !== "object" || raw === null) return { reason: "entry is not an object" };
    const entry = raw as TokenEntry;
    if (entry.chain !== chain) continue; // foreign chains are expected, see `TokenSource`

    if (typeof entry.address !== "string" || !LOWERCASE_ADDRESS.test(entry.address)) {
      return { reason: `not a lowercase 0x address: ${String(entry.address)}` };
    }
    if (!TOKEN_ROLES.includes(entry.role)) {
      return { reason: `unknown role "${String(entry.role)}" for ${entry.address}` };
    }
    const authority = ROLE_AUTHORITY[entry.role];
    if (authority !== undefined && !authority.includes(sourceId)) {
      return { reason: `role "${entry.role}" may only come from "${authority.join('" or "')}", not "${sourceId}"` };
    }

    // listed twice by one source (manual allow + deny): the higher-precedence role wins
    const seen = byAddress.get(entry.address);
    if (!seen || precedence(entry.role) < precedence(seen.role)) byAddress.set(entry.address, entry);
  }
  return { entries: [...byAddress.values()] };
}

function diff(before: EffectiveWhitelist, after: EffectiveWhitelist): WhitelistChange | null {
  const change: WhitelistChange = { added: [], removed: [], roleChanged: [] };
  for (const [address, token] of after.tokens) {
    const previous = before.tokens.get(address);
    if (!previous) change.added.push(token);
    else if (previous.role !== token.role) change.roleChanged.push({ token, previous: previous.role });
  }
  for (const [address, token] of before.tokens) {
    if (!after.tokens.has(address)) change.removed.push(token);
  }
  const changed = change.added.length + change.removed.length + change.roleChanged.length > 0;
  return changed ? change : null;
}

export function createWhitelistManager(options: WhitelistManagerOptions): WhitelistManager {
  const { db, config, sources, now = Date.now, log = console } = options;
  const listeners = new Set<(change: WhitelistChange) => void>();
  const timers: ReturnType<typeof setInterval>[] = [];
  const inFlight = new Set<string>();
  let stopped = false;

  const isEnabled = (sourceId: string) => config.sources[sourceId]?.enabled === true;

  function effective(): EffectiveWhitelist {
    const tokens = new Map<Address, EffectiveToken>();
    const deniedBy = new Map<Address, string[]>();

    for (const row of listWhitelistRows(db, config.chain)) {
      if (!row.active || !isEnabled(row.source)) continue;
      if (row.role === "deny") {
        deniedBy.set(row.address, [...(deniedBy.get(row.address) ?? []), row.source]);
        continue;
      }
      const token = tokens.get(row.address);
      // only the manual list says which token is a stablecoin, as it alone says which is a hub
      const stablecoin = row.source === MANUAL_SOURCE_ID && (row.meta as { stablecoin?: unknown } | undefined)?.stablecoin === true;
      if (!token) {
        tokens.set(row.address, { address: row.address, role: row.role, sources: [row.source], ...(stablecoin && { stablecoin }) });
      } else {
        token.sources.push(row.source);
        if (precedence(row.role) < precedence(token.role)) token.role = row.role;
        if (stablecoin) token.stablecoin = true;
      }
    }
    const denied = new Set<Address>();
    for (const [address, sources] of deniedBy) {
      // a consumer's ban never takes a quote asset, and with it thousands of pools: only the manual list can
      if (tokens.get(address)?.role === "hub" && sources.every((source) => source === BANS_SOURCE_ID)) continue;
      denied.add(address);
      tokens.delete(address); // otherwise deny always wins
    }

    const wrapped = tokens.get(config.wrappedNative);
    if (wrapped && !denied.has(NATIVE_CURRENCY) && !tokens.has(NATIVE_CURRENCY)) {
      tokens.set(NATIVE_CURRENCY, {
        address: NATIVE_CURRENCY,
        role: wrapped.role,
        sources: [...wrapped.sources],
        ...(wrapped.stablecoin && { stablecoin: true as const }),
        aliasOf: wrapped.address,
      });
    }
    return { tokens, denied };
  }

  async function refresh(sourceId: string, { force = false } = {}): Promise<RefreshOutcome> {
    const source = sources.find((s) => s.id === sourceId);
    if (!source || !isEnabled(sourceId)) return { status: "disabled" };

    let payload: unknown;
    try {
      payload = await source.fetch(config.chain);
    } catch (error) {
      if (stopped) return { status: "stopped" };
      log.warn(`[whitelist] ${sourceId}: refresh failed, keeping the last known good set`, error);
      return { status: "failed", error };
    }
    if (stopped) return { status: "stopped" };

    const normalized = normalize(payload, config.chain, sourceId);
    if ("reason" in normalized) {
      log.error(`[whitelist] ${sourceId}: MALFORMED refresh rejected — ${normalized.reason}`);
      return { status: "malformed", reason: normalized.reason };
    }
    const { entries } = normalized;
    const settings = config.sources[sourceId];
    if (entries.length === 0 && settings?.acceptsEmpty !== true) {
      log.warn(`[whitelist] ${sourceId}: refresh has no entries for ${config.chain}, ignored`);
      return { status: "empty" };
    }

    const listed = new Set(entries.map((entry) => entry.address));
    const active = listWhitelistRows(db, config.chain, sourceId).filter((row) => row.active);
    const removing = active.filter((row) => !listed.has(row.address)).length;
    const threshold = settings?.massRemovalThreshold ?? config.massRemovalThreshold;
    if (!force && active.length > 0 && removing / active.length > threshold) {
      log.error(
        `[whitelist] ${sourceId}: REFRESH HELD — it would remove ${removing} of ${active.length} ` +
          `active entries (threshold ${threshold}). Nothing applied; refresh with force to accept.`
      );
      return { status: "held", removing, of: active.length };
    }

    const before = effective();
    applySourceRefresh(db, {
      chain: config.chain,
      source: sourceId,
      entries,
      now: now(),
      gracePeriodMs: settings?.gracePeriodMs ?? config.gracePeriodMs,
    });
    const after = effective();
    const change = diff(before, after);
    const spared = entries.filter((entry) => entry.role === "deny" && after.tokens.get(entry.address)?.role === "hub");
    if (spared.length > 0) {
      log.warn(`[whitelist] ${sourceId}: a hub cannot be banned, ignored for ${spared.map((entry) => entry.address).join(", ")}`);
    }

    if (change) {
      log.info(
        `[whitelist] ${sourceId}: +${change.added.length} -${change.removed.length} ` +
          `~${change.roleChanged.length}`
      );
      for (const listener of listeners) listener(change);
    }
    return { status: "applied", change };
  }

  /** `refresh` never rejects, but a timer tick must also never overlap a slow previous one */
  async function tick(sourceId: string): Promise<void> {
    if (inFlight.has(sourceId)) return;
    inFlight.add(sourceId);
    try {
      await refresh(sourceId);
    } catch (error) {
      log.error(`[whitelist] ${sourceId}: refresh crashed`, error);
    } finally {
      inFlight.delete(sourceId);
    }
  }

  return {
    effective,
    refresh,
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      if (timers.length > 0) return;
      for (const source of sources) {
        if (!isEnabled(source.id)) continue;
        void tick(source.id);
        timers.push(setInterval(() => void tick(source.id), source.refreshMs));
      }
    },
    stop() {
      stopped = true;
      for (const timer of timers.splice(0)) clearInterval(timer);
    },
  };
}
