import type { StreamId } from "@/redis/contract";
import { streamIdOf } from "@/redis/publisher";
import { stateStreamScopes } from "@/tracker/runner/state-families";
import { normalizeStreamScope } from "@/tracker/state/scope";
import type { NormalizedChain } from "@/types/chains";

/**
 * The streams a chain's tracker publishes, named as its streams name themselves (a v4 PoolManager
 * in lower case). They come from the chain's config, not from Redis: a stopped tracker leaves no
 * keys there to be found missing.
 */
export function expectedStreams(chain: NormalizedChain): StreamId[] {
  return stateStreamScopes(chain).map((scope) => streamIdOf(normalizeStreamScope(scope)));
}
