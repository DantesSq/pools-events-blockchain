import type { ChainConfig } from "@/chains/types";
import type { NormalizedChain } from "@/types/chains";

/** The file the tracker works in: whitelist, tokens, bans, cursors and checkpoints. */
export function trackerDbPath(chain: NormalizedChain): string {
  return `data/${chain}.db`;
}

/** The file of every pool and of discovery's coverage: a file of its own on a chain with `separateRegistry` (D82). */
export function registryDbPath(config: Pick<ChainConfig, "chain" | "separateRegistry">): string {
  return config.separateRegistry ? `data/${config.chain}.registry.db` : trackerDbPath(config.chain);
}
