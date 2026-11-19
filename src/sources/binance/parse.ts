import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { TokenEntry } from "../types";

/**
 * Binance names networks its own way (Polygon is MATIC, Avalanche is AVAXC), so a chain is added
 * here only after its code was read off a recorded coin list, never by assuming the names match.
 */
const NETWORK_CODES: Partial<Record<NormalizedChain, string>> = {
  ETH: "ETH",
  BSC: "BSC",
  BASE: "BASE",
  ROBINHOOD: "ROBINHOOD",
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

type CoinList = { code?: unknown; success?: unknown; data?: unknown };
type Coin = { coin?: unknown; networkList?: unknown };
type Listing = { network?: unknown; contractAddress?: unknown };

/**
 * This chain's tokens out of Binance's coin list: every coin with a contract address on the
 * chain's network is a `target`. The network's own coin has no contract and is skipped. Whether
 * Binance trades the coin today or has its deposits open is ignored on purpose: a paused token is
 * still one we want prices for.
 *
 * Throws on any other shape: a list quietly cut short would reach the whitelist as removals.
 */
export function parseBinanceTokens(payload: unknown, chain: NormalizedChain): TokenEntry[] {
  const network = NETWORK_CODES[chain];
  if (network === undefined) throw new Error(`Binance coin list: no network code known for ${chain}`);

  const body = (payload ?? {}) as CoinList;
  if (body.success !== true || body.code !== "000000" || !Array.isArray(body.data)) {
    throw new Error("Binance coin list: unexpected answer");
  }

  const entries: TokenEntry[] = [];
  for (const coin of body.data as Coin[]) {
    if (typeof coin?.coin !== "string" || !Array.isArray(coin.networkList)) {
      throw new Error("Binance coin list: malformed coin");
    }
    for (const listing of coin.networkList as Listing[]) {
      if (listing?.network !== network || !listing.contractAddress) continue;
      const { contractAddress } = listing;
      if (typeof contractAddress !== "string" || !ADDRESS.test(contractAddress)) {
        throw new Error(`Binance coin list: ${coin.coin} has a malformed ${network} contract address`);
      }
      entries.push({ chain, address: contractAddress.toLowerCase() as Address, role: "target", symbol: coin.coin });
    }
  }
  return entries;
}
