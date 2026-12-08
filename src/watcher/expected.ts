import type { StreamId } from "@/redis/contract";
import { streamIdOf } from "@/redis/publisher";
import { stateFamilies } from "@/tracker/runner/state-families";
import { normalizeStreamScope } from "@/tracker/state/scope";
import type { StreamScope } from "@/tracker/state/types";
import { v2StreamScope } from "@/tracker/v2/state";
import { v3StreamScope } from "@/tracker/v3/state";
import { v4StreamScope } from "@/tracker/v4/state";
import type { NormalizedChain } from "@/types/chains";

/**
 * The streams a chain's tracker publishes, named as its streams name themselves (a v4 PoolManager
 * in lower case). They come from the chain's config, not from Redis: a stopped tracker leaves no
 * keys there to be found missing.
 */
export function expectedStreams(chain: NormalizedChain): StreamId[] {
  const { v4, v3 } = stateFamilies(chain, { v4: true, v3: true });
  const scopes: StreamScope[] = [
    v2StreamScope(chain),
    ...(v3 ? [v3StreamScope(chain)] : []),
    ...v4.map(({ poolManager }) => v4StreamScope(chain, poolManager)),
  ];
  return scopes.map((scope) => streamIdOf(normalizeStreamScope(scope)));
}
