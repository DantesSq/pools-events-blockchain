import type { StreamId } from "@/redis/contract";
import { streamIdOf } from "@/redis/publisher";
import { v4VenueBySourceId } from "@/pools/v4/protocols/registry";
import { stateStreamScopes } from "@/tracker/runner/state-families";
import { normalizeStreamScope } from "@/tracker/state/scope";
import type { StreamScope } from "@/tracker/state/types";
import type { NormalizedChain } from "@/types/chains";

/** `id` is how Redis names the stream; `label` is how the watcher's messages name it */
export type WatchedStream = { id: StreamId; label: string };

/**
 * The streams a chain's tracker publishes. They come from the chain's config, not from Redis: a
 * stopped tracker leaves no keys there to be found missing.
 */
export function expectedStreams(chain: NormalizedChain): WatchedStream[] {
  const scopes = stateStreamScopes(chain).map((scope) => normalizeStreamScope(scope));
  return uniqueLabels(scopes.map((scope) => ({ id: streamIdOf(scope), label: streamLabel(chain, scope) })));
}

/** `v4:uniswap` for a PoolManager the registry knows, as discovery names its deployments */
function streamLabel(chain: NormalizedChain, scope: StreamScope): string {
  const venue = scope.family === "v4" ? v4VenueBySourceId(chain, scope.stream) : null;
  return venue ? `v4:${venue.protocol.id}` : streamIdOf(scope);
}

/** A problem is keyed by its label, so two managers of one protocol on a chain keep their ids. */
export function uniqueLabels(streams: readonly WatchedStream[]): WatchedStream[] {
  return streams.map(({ id, label }) => ({ id, label: streams.filter((other) => other.label === label).length === 1 ? label : id }));
}
