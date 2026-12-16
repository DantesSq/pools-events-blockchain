import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";

/**
 * The whitelist answers "which tokens do we care about" and nothing else. It is NOT a statement
 * about token safety: trust flags (fee-on-transfer, rebasing, restricted) live in the `tokens`
 * table, are found by simulation, and are orthogonal to everything here.
 *
 * IDENTITY IS (chain, address). Nothing in this folder matches, resolves or deduplicates by
 * symbol — `symbol` is a display hint that the chain overrides on promotion.
 *
 * `chain` is a `NormalizedChain` — the one chain vocabulary shared by every app on the VPS, so an
 * entry arriving from the bridges or CEX project needs no translation. Numeric chain ids appear
 * only inside the chain config, for RPC.
 */

/**
 * Ordered by PRECEDENCE, highest first. A token listed by several sources takes the first role in
 * this list that any of them assigns, so a Binance-listed token that is also a manual hub is a hub,
 * and a denied token is denied no matter who else lists it.
 *
 *  - `deny`      never tracked, never a connector. The manual source, and the ban list (D65), whose
 *                deny never removes a hub.
 *  - `hub`       quote asset. Designated in the manual source only. NEVER EXPANDS: a hub does not
 *                pull in its pools — WETH alone would drag in hundreds of thousands.
 *  - `target`    a token we want prices for. Any source may list one.
 *  - `connector` derived, never listed by hand — the `auto-connector` source only.
 */
export const TOKEN_ROLES = ["deny", "hub", "target", "connector"] as const;
export type TokenRole = (typeof TOKEN_ROLES)[number];

export const MANUAL_SOURCE_ID = "manual";
export const BINANCE_SOURCE_ID = "binance";
export const CEX_SOURCE_ID = "cex";
export const BRIDGES_SOURCE_ID = "bridges";
export const AUTO_CONNECTOR_SOURCE_ID = "auto-connector";
export const BANS_SOURCE_ID = "bans";

export interface TokenEntry {
  chain: NormalizedChain;
  /** LOWERCASE 0x — the manager rejects a refresh carrying a checksummed or malformed address */
  address: Address;
  role: TokenRole;
  /** hint only — never an identity, and `decimals()`/`symbol()` on-chain win on promotion */
  symbol?: string;
  /**
   * source-specific and JSON-serialisable. The manager reads one key of it, from the manual source
   * only: `stablecoin: true`
   */
  meta?: unknown;
}

/**
 * Where whitelisted tokens come from.
 *
 * `fetch` returns the FULL CURRENT SET, never a delta, and THROWS on failure. The manager diffs
 * the result against the database, so a source keeps no memory of what it already reported and a
 * missed refresh heals itself on the next one. Returning `[]` to signal an error is wrong: an
 * empty set is indistinguishable from "delist everything", which is why the manager ignores it.
 *
 * `chain` IS A HINT, NOT A PROMISE ABOUT THE RESULT. An exchange or a sibling project typically
 * answers with every network it knows in one payload, and a source may hand that back as is. The
 * manager keeps only the entries whose `chain` is its own and drops the rest silently — foreign
 * chains are expected, not malformed. What is left after that filter is "the full current set"
 * for every rule above, so a payload with nothing for this chain counts as EMPTY and changes
 * nothing.
 */
export interface TokenSource {
  /** "manual" | "binance" | "cex" | "bridges" | "auto-connector" | ... — the provenance key in `whitelist_entries` */
  id: string;
  refreshMs: number;
  fetch(chain: NormalizedChain): Promise<TokenEntry[]>;
}
