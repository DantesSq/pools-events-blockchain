import type { ChainConfig, RpcCapabilities } from "@/chains/types";
import { RpcError } from "../providers/errors";
import type { BlockInterval } from "./intervals";

export type LogFilterShape = "address" | "sparse-topic" | "dense-topic";

type RangeState = { shape: LogFilterShape; range: number; successes: number };
type EndpointState = { ceilings: Map<LogFilterShape, number>; streams: Map<string, RangeState> };

const capabilityByShape = {
  address: "maxLogsRangeByAddress",
  "sparse-topic": "maxLogsRangeBySparseTopic",
  "dense-topic": "maxLogsRangeByDenseTopic",
} as const;

function spanSize(span: BlockInterval): bigint {
  if (span.from < 0n || span.to < span.from) throw new Error("Invalid block interval");
  return span.to - span.from + 1n;
}

export function createRangeController(config: ChainConfig["getLogs"]) {
  const { minUsefulRange, maxRange } = config;
  if (!Number.isSafeInteger(minUsefulRange) || !Number.isSafeInteger(maxRange) || minUsefulRange < 1 || maxRange < minUsefulRange) {
    throw new Error("Invalid log range limits");
  }

  const endpoints = new Map<string, EndpointState>();

  function stateFor(endpoint: string, streamId: string, shape: LogFilterShape, measured: RpcCapabilities) {
    if (!streamId.trim()) throw new Error("Log stream ID must not be empty");
    const limit = measured[capabilityByShape[shape]];
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error(`No usable measured log range for ${shape}`);
    }
    let owner = endpoints.get(endpoint);
    if (!owner) {
      owner = { ceilings: new Map(), streams: new Map() };
      endpoints.set(endpoint, owner);
    }
    const ceiling = Math.min(owner.ceilings.get(shape) ?? maxRange, limit, maxRange);
    owner.ceilings.set(shape, ceiling);
    let state = owner.streams.get(streamId);
    if (!state) {
      state = { shape, range: ceiling, successes: 0 };
      owner.streams.set(streamId, state);
    }
    if (state.shape !== shape) throw new Error("Log stream filter shape changed");
    if (state.range > ceiling) {
      state.range = ceiling;
      state.successes = 0;
    }
    return { owner, state, ceiling };
  }

  return {
    next(endpoint: string, streamId: string, shape: LogFilterShape, measured: RpcCapabilities, remaining: BlockInterval): BlockInterval {
      spanSize(remaining);
      const { state } = stateFor(endpoint, streamId, shape, measured);
      const end = remaining.from + BigInt(state.range) - 1n;
      return { from: remaining.from, to: end < remaining.to ? end : remaining.to };
    },

    succeeded(endpoint: string, streamId: string, shape: LogFilterShape, measured: RpcCapabilities, span: BlockInterval): void {
      const size = spanSize(span);
      const { state, ceiling } = stateFor(endpoint, streamId, shape, measured);
      // A clipped final page does not demonstrate that the full range works.
      if (size !== BigInt(state.range)) return;
      state.successes += 1;
      if (state.successes === 3) {
        state.range = state.range >= ceiling / 2 ? ceiling : state.range * 2;
        state.successes = 0;
      }
    },

    failed(endpoint: string, streamId: string, shape: LogFilterShape, measured: RpcCapabilities, span: BlockInterval, error: RpcError): void {
      const size = spanSize(span);
      const { owner, state, ceiling } = stateFor(endpoint, streamId, shape, measured);
      state.successes = 0;
      const halved = size > 1n ? size / 2n : 1n;
      if (error.kind === "timeout") {
        state.range = Number(halved < BigInt(state.range) ? halved : BigInt(state.range));
        throw error;
      }
      if (error.kind !== "range-too-wide" && error.kind !== "too-many-results") throw error;
      if (size === 1n) {
        if (error.kind === "too-many-results") {
          throw new RpcError(`Log stream ${streamId} exceeds the result limit at block ${span.from}`, {
            method: "eth_getLogs",
            knownKind: "stuck-stream",
            cause: error,
          });
        }
        // Another endpoint may still serve this block; `unsupported` fails over without a health penalty.
        throw new RpcError(`Endpoint refuses a one-block log range for stream ${streamId}`, {
          method: "eth_getLogs",
          knownKind: "unsupported",
          cause: error,
        });
      }

      let reduced = halved;
      if (error.kind === "range-too-wide") {
        const cap = error.providerStatedMaxRange;
        const stated = cap !== undefined && Number.isSafeInteger(cap) && cap >= 1 && BigInt(cap) < size;
        if (stated) reduced = BigInt(cap);
        // A clipped tail page says nothing about the endpoint's cap unless the provider states one.
        if (stated || size === BigInt(state.range)) {
          owner.ceilings.set(shape, Number(reduced < BigInt(ceiling) ? reduced : BigInt(ceiling)));
        }
      } else {
        const suggested = error.providerSuggestedSpan;
        // Only a shorter prefix can be retried without skipping unscanned blocks.
        if (suggested && suggested.from === span.from && suggested.to >= span.from && suggested.to < span.to) {
          reduced = suggested.to - suggested.from + 1n;
        }
      }
      state.range = Number(reduced < BigInt(state.range) ? reduced : BigInt(state.range));
    },
  };
}
