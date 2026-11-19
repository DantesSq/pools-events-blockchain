import { decimalField, decodeBand, encodeBand, integerField, UNSIGNED } from "../../clmm/codec";
import type { V3TrackedState } from "./types";

const LABEL = "v3 checkpoint state";

/** Checkpoint form: every bigint as a decimal string, as the `checkpoints` table documents. */
export function encodeV3State(state: V3TrackedState): string {
  const { band } = state;
  return JSON.stringify({
    sqrtPriceX96: String(state.sqrtPriceX96), tick: state.tick, fee: state.fee,
    liquidity: String(state.liquidity), blockNumber: String(state.blockNumber),
    band: band && encodeBand(band),
    inconsistent: state.inconsistent,
  });
}

export function decodeV3State(json: string): V3TrackedState {
  const parsed: unknown = JSON.parse(json);
  if (parsed === null || typeof parsed !== "object") throw new Error(`${LABEL} is not an object`);
  const values = parsed as Record<string, unknown>;
  if (values.inconsistent !== undefined && values.inconsistent !== true) throw new Error(`${LABEL}: inconsistent is not true`);
  return {
    sqrtPriceX96: decimalField(values.sqrtPriceX96, UNSIGNED, "sqrtPriceX96", LABEL),
    tick: integerField(values.tick, "tick", LABEL),
    fee: integerField(values.fee, "fee", LABEL),
    liquidity: decimalField(values.liquidity, UNSIGNED, "liquidity", LABEL),
    blockNumber: decimalField(values.blockNumber, UNSIGNED, "blockNumber", LABEL),
    ...(values.band !== undefined && { band: decodeBand(values.band, LABEL) }),
    ...(values.inconsistent === true && { inconsistent: true as const }),
  };
}
