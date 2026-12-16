import { isAddress, zeroAddress, type Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { TokenEntry } from "../types";

export type BridgeToken = { address: Address; symbol?: string; bridges: string[] };
export type BridgeTokens = { tokens: BridgeToken[]; badAddresses: number };

type BridgeList = { v?: unknown; chain?: unknown; tokens?: unknown };
type ListedToken = { address?: unknown; symbol?: unknown; sources?: unknown };

/**
 * One chain's list as `bridges.service` of dex-cex-arb writes it (`src/bridges/token-publisher.ts`
 * there). Throws on a list of another shape, version or chain. A bad address is skipped and counted:
 * passed on, it would make the whitelist manager refuse every other token with it.
 *
 * The age of the list (`at`) is not checked: when its writer stops, the last list is still good.
 */
export function parseBridgeTokens(json: string, chain: NormalizedChain): BridgeTokens {
  const list = parseJson(json);
  if (list?.v !== 1) throw new Error(`bridge tokens: version ${JSON.stringify(list?.v)}, not 1`);
  if (list.chain !== chain) throw new Error(`bridge tokens: a list of ${JSON.stringify(list.chain)}, not ${chain}`);
  if (!Array.isArray(list.tokens)) throw new Error("bridge tokens: no list of tokens");

  const tokens: BridgeToken[] = [];
  let badAddresses = 0;
  for (const listed of list.tokens as (ListedToken | null)[]) {
    const address = listed?.address;
    // address(0) is the native currency: the whitelist derives it from the wrapped token
    if (typeof address !== "string" || !isAddress(address, { strict: false }) || address === zeroAddress) { badAddresses++; continue; }
    tokens.push({
      address: address.toLowerCase() as Address,
      ...(typeof listed?.symbol === "string" && { symbol: listed.symbol }),
      bridges: Array.isArray(listed?.sources) ? listed.sources.filter((source) => typeof source === "string") : [],
    });
  }
  return { tokens, badAddresses };
}

/** Every token as a `target`; the bridges that carry it travel in `meta`. */
export function bridgeTokenEntries(tokens: Iterable<BridgeToken>, chain: NormalizedChain): TokenEntry[] {
  return [...tokens].map(({ address, symbol, bridges }) => ({ chain, address, role: "target", symbol, meta: { bridges } }));
}

function parseJson(json: string): BridgeList | null {
  try { return JSON.parse(json); } catch { throw new Error("bridge tokens: not JSON"); }
}
