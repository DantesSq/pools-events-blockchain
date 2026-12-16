import { readKey } from "@/redis/read-key";
import type { NormalizedChain } from "@/types/chains";

/** `bridges.service` of dex-cex-arb owns these keys, in the cex Redis: nothing here may write to them. */
export function bridgeTokensKey(chain: NormalizedChain): string {
  return `bridges:v1:tokens:${chain}`;
}

/** The chain's list as its writer left it, null when there is none. */
export async function readBridgeTokens(url: string, chain: NormalizedChain): Promise<string | null> {
  return readKey(url, bridgeTokensKey(chain), "cex Redis");
}
