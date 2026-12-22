import { isAddress, type Address } from "viem";
import { decimalField, decodeBand, encodeBand, integerField, UNSIGNED } from "../../clmm/codec";
import type { AlgebraTrackedState } from "./types";

const LABEL = "algebra checkpoint state";

export function encodeAlgebraState(state: AlgebraTrackedState): string {
  const { band } = state;
  return JSON.stringify({
    sqrtPriceX96: String(state.sqrtPriceX96),
    tick: state.tick,
    tickSpacing: state.tickSpacing,
    feeZto: state.feeZto,
    feeOtz: state.feeOtz,
    liquidity: String(state.liquidity),
    blockNumber: String(state.blockNumber),
    ...(state.pluginConfig !== undefined && { pluginConfig: state.pluginConfig }),
    ...(state.plugin !== undefined && { plugin: state.plugin }),
    band: band && encodeBand(band),
    inconsistent: state.inconsistent,
  });
}

export function decodeAlgebraState(json: string): AlgebraTrackedState {
  const parsed: unknown = JSON.parse(json);
  if (parsed === null || typeof parsed !== "object") throw new Error(`${LABEL} is not an object`);
  const values = parsed as Record<string, unknown>;
  if (values.inconsistent !== undefined && values.inconsistent !== true) {
    throw new Error(`${LABEL}: inconsistent is not true`);
  }
  let plugin: Address | undefined;
  if (values.plugin !== undefined) {
    if (typeof values.plugin !== "string" || !isAddress(values.plugin, { strict: false })) {
      throw new Error(`${LABEL}: plugin is not an address`);
    }
    plugin = values.plugin.toLowerCase() as Address;
  }
  return {
    sqrtPriceX96: decimalField(values.sqrtPriceX96, UNSIGNED, "sqrtPriceX96", LABEL),
    tick: integerField(values.tick, "tick", LABEL),
    tickSpacing: integerField(values.tickSpacing, "tickSpacing", LABEL),
    feeZto: integerField(values.feeZto, "feeZto", LABEL),
    feeOtz: integerField(values.feeOtz, "feeOtz", LABEL),
    liquidity: decimalField(values.liquidity, UNSIGNED, "liquidity", LABEL),
    blockNumber: decimalField(values.blockNumber, UNSIGNED, "blockNumber", LABEL),
    ...(values.pluginConfig !== undefined && { pluginConfig: integerField(values.pluginConfig, "pluginConfig", LABEL) }),
    ...(plugin !== undefined && { plugin }),
    ...(values.band !== undefined && { band: decodeBand(values.band, LABEL) }),
    ...(values.inconsistent === true && { inconsistent: true as const }),
  };
}
