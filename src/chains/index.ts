import type { NormalizedChain } from "@/types/chains";
import type { ChainConfig } from "./types";
import { BASE } from "./base";
import { BSC } from "./bsc";
import { ETHEREUM } from "./ethereum";
import { ROBINHOOD } from "./robinhood";

/** Every chain the tracker can run on. One tracker process per entry, chosen by name at start. */
export const CHAINS: Partial<Record<NormalizedChain, ChainConfig>> = {
  ETH: ETHEREUM,
  BASE,
  BSC,
  ROBINHOOD,
};

export function getChainConfig(chain: string): ChainConfig {
  const config = (CHAINS as Record<string, ChainConfig | undefined>)[chain];
  if (!config) {
    throw new Error(`no chain config for "${chain}" — configured: ${Object.keys(CHAINS).join(", ")}`);
  }
  return config;
}
