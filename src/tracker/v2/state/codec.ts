import type { V2TrackedState } from "./types";

const FIELDS = ["reserve0", "reserve1", "blockNumber"] as const;
const DECIMAL = /^(0|[1-9][0-9]*)$/;

/** checkpoint form: every bigint as a decimal string, as the `checkpoints` table documents */
export function encodeV2State(state: V2TrackedState): string {
  return JSON.stringify({ reserve0: String(state.reserve0), reserve1: String(state.reserve1), blockNumber: String(state.blockNumber) });
}

export function decodeV2State(json: string): V2TrackedState {
  const parsed: unknown = JSON.parse(json);
  if (parsed === null || typeof parsed !== "object") throw new Error("v2 checkpoint state is not an object");
  const values = parsed as Record<string, unknown>;
  const decoded = {} as Record<(typeof FIELDS)[number], bigint>;
  for (const field of FIELDS) {
    const value = values[field];
    if (typeof value !== "string" || !DECIMAL.test(value)) throw new Error(`v2 checkpoint state: ${field} is not a decimal string`);
    decoded[field] = BigInt(value);
  }
  return decoded;
}
