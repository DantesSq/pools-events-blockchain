import type { NormalizedChain } from "@/types/chains";
import { BINANCE_SOURCE_ID, type TokenEntry, type TokenSource } from "../types";
import { parseBinanceTokens } from "./parse";

const COIN_LIST_URL = "https://www.binance.com/bapi/capital/v1/public/capital/getNetworkCoinAll";
const HOUR = 3_600_000;

/** One GET of the public coin list: about 2 MB, no key. Any failure throws. */
async function fetchBinanceTokens(chain: NormalizedChain): Promise<TokenEntry[]> {
  const response = await fetch(COIN_LIST_URL, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Binance coin list: HTTP ${response.status}`);
  return parseBinanceTokens(await response.json(), chain);
}

/**
 * Binance's listed tokens as targets, FOR TEST RUNS: a few hundred real tokens per chain make the
 * tracker follow far more pairs than the hand-written list does. No default config enables it; the
 * runner adds it under `--binance-targets`. Exchange tokens for production are to come from the CEX
 * project, over Redis. Listings change slowly, so one refresh an hour is plenty.
 */
export const BINANCE_SOURCE: TokenSource = { id: BINANCE_SOURCE_ID, refreshMs: HOUR, fetch: fetchBinanceTokens };
