import type { NormalizedChain } from "@/types/chains";
import type { ChainConfig } from "./types";
import { ARBITRUM } from "./arbitrum";
import { BASE } from "./base";
import { BSC } from "./bsc";
import { CHILIZ } from "./chiliz";
import { ETHEREUM } from "./ethereum";
import { KUB } from "./kub";
import { MANTLE } from "./mantle";
import { POLYGON } from "./polygon";
import { ROBINHOOD } from "./robinhood";

/** Every chain the tracker can run on. One tracker process per entry, chosen by name at start. */
export const CHAINS: Partial<Record<NormalizedChain, ChainConfig>> = {
  ETH: ETHEREUM,
  BASE,
  BSC,
  ROBINHOOD,
  // live settings since 2026-12-20, not yet run (D83)
  POLYGON,
  ARBITRUM,
  // quiet chains: read every block on its own, as ETH is; not yet run on the VPS
  CHZ: CHILIZ,
  MANTLE,
  KUB,
};

export function getChainConfig(chain: string): ChainConfig {
  const config = (CHAINS as Record<string, ChainConfig | undefined>)[chain];
  if (!config) {
    throw new Error(`no chain config for "${chain}" — configured: ${Object.keys(CHAINS).join(", ")}`);
  }
  return config;
}
