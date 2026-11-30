import { isAddress, zeroAddress, type Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { TokenEntry } from "../types";

/** One `cex:v2:chain:{EX}_{BASE}` key; a null value is a key gone between the scan and the read. */
export type CexChainRow = { key: string; value: string | null };

export type CexToken = { address: Address; symbol: string; venues: string[] };

export type CexVenue = {
  /** assets the venue lists anywhere; an asset it delisted keeps its key with no networks and is not counted */
  assets: number;
  tokens: number;
  noContract: number;
  badAddress: number;
  /** the latest `receivedAt`: when a row of this venue last CHANGED, since cex does not rewrite an unchanged one */
  lastChangeAt: number;
};

export type CexTokens = {
  /** by address */
  tokens: CexToken[];
  venues: Map<string, CexVenue>;
  retiredRows: number;
  malformedRows: number;
};

export const CEX_CHAIN_KEY_PREFIX = "cex:v2:chain:";

/**
 * Venues cex archived. Their keys are never deleted and never change again, so they would be
 * listed forever. The names are cex's own (`ARCHIVED_EXCHANGES`, `src/connectors/registry.ts`).
 */
const RETIRED_VENUES: ReadonlySet<string> = new Set(["Ascendex", "Bitmart", "CoinEx"]);

type Snapshot = { networks: unknown[]; receivedAt: number };
type Network = { chain?: unknown; contractAddress?: unknown };

/**
 * The chain's tokens out of cex's chain rows: every asset a venue lists with a contract on the
 * chain. Whether its deposits are open is ignored, as for Binance: a paused token is still one we
 * want prices for.
 *
 * A bad address is skipped and counted, where the Binance parser throws. cex passes on whatever
 * each venue wrote: Gate alone lists hundreds of `invalid-ARM-8700267-380`. Throwing would leave
 * the whole list to the worst venue on it.
 *
 * Throws when most rows do not parse: that is a changed payload, not a few bad rows.
 */
export function parseCexTokens(rows: Iterable<CexChainRow>, chain: NormalizedChain): CexTokens {
  const tokens = new Map<Address, CexToken>();
  const venues = new Map<string, CexVenue>();
  let retiredRows = 0;
  let malformedRows = 0;
  let parsedRows = 0;

  // SCAN answers in no fixed order; sorted, the same rows always give the same symbol
  const ordered = [...rows].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const { key, value } of ordered) {
    if (value === null) continue;
    const listing = splitChainKey(key);
    const snapshot = parseSnapshot(value);
    if (!listing || !snapshot) { malformedRows++; continue; }
    parsedRows++;
    if (RETIRED_VENUES.has(listing.venue)) { retiredRows++; continue; }

    const venue = venues.get(listing.venue) ?? { assets: 0, tokens: 0, noContract: 0, badAddress: 0, lastChangeAt: 0 };
    venues.set(listing.venue, venue);
    venue.lastChangeAt = Math.max(venue.lastChangeAt, snapshot.receivedAt);
    if (snapshot.networks.length > 0) venue.assets++;

    for (const network of snapshot.networks as (Network | null)[]) {
      if (network?.chain !== chain) continue;
      const { contractAddress } = network;
      if (contractAddress === null || contractAddress === undefined) { venue.noContract++; continue; }
      // address(0) is the native currency: the whitelist derives it from the wrapped token, no venue may list it
      if (typeof contractAddress !== "string" || !isAddress(contractAddress, { strict: false }) || contractAddress === zeroAddress) {
        venue.badAddress++;
        continue;
      }
      const address = contractAddress.toLowerCase() as Address;
      const token = tokens.get(address);
      if (token?.venues.includes(listing.venue)) continue;
      if (token) token.venues.push(listing.venue);
      else tokens.set(address, { address, symbol: listing.symbol, venues: [listing.venue] });
      venue.tokens++;
    }
  }

  if (malformedRows > parsedRows) throw new Error(`cex chain rows: ${malformedRows} of ${malformedRows + parsedRows} are malformed`);
  return {
    tokens: [...tokens.values()].sort((a, b) => (a.address < b.address ? -1 : 1)),
    venues: new Map([...venues].sort(([a], [b]) => (a < b ? -1 : 1))),
    retiredRows, malformedRows,
  };
}

/** Every token as a `target`; the venues that list it travel in `meta`. */
export function cexTokenEntries(tokens: Iterable<CexToken>, chain: NormalizedChain): TokenEntry[] {
  return [...tokens].map(({ address, symbol, venues }) => ({ chain, address, role: "target", symbol, meta: { venues } }));
}

/** On the first underscore: no venue name holds one, a symbol may (`K_OLD`). */
function splitChainKey(key: string): { venue: string; symbol: string } | null {
  if (!key.startsWith(CEX_CHAIN_KEY_PREFIX)) return null;
  const suffix = key.slice(CEX_CHAIN_KEY_PREFIX.length);
  const at = suffix.indexOf("_");
  return at > 0 && at < suffix.length - 1 ? { venue: suffix.slice(0, at), symbol: suffix.slice(at + 1) } : null;
}

function parseSnapshot(value: string): Snapshot | null {
  let snapshot: Partial<Snapshot> | null;
  try { snapshot = JSON.parse(value); } catch { return null; }
  return Array.isArray(snapshot?.networks) && typeof snapshot.receivedAt === "number" ? (snapshot as Snapshot) : null;
}
