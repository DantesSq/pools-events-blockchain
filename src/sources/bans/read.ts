import { bansKey } from "@/redis/contract";
import { readKey } from "@/redis/read-key";
import type { NormalizedChain } from "@/types/chains";

/**
 * The ban list as its writer left it, null when there is none. Not over the publisher's connection:
 * that may be inside a transaction when a timer asks.
 */
export async function readBanList(url: string, chain: NormalizedChain): Promise<string | null> {
  return readKey(url, bansKey(chain), "dex Redis");
}
