import { isSupportedIntegralPluginConfig } from "@/pools/algebra/core/plugin";
import { applyLiquidityDelta } from "../../clmm/band";
import type { StateLog } from "../../state/stream";
import type { AlgebraPoolEvent, AlgebraTrackedState } from "./types";

/**
 * Applies a decoded Algebra pool log onto a draft state:
 * - `swap`: absolute price/tick/liquidity; for Integral, updates directional fee when `overrideFee > 0`
 * - `liquidity`: `Mint`/`Burn` delta via `applyLiquidityDelta`
 * - `fee`: absolute `(feeZto, feeOtz)` update (`Fee(uint16,uint16)` or `Fee(uint16)`)
 * - `tick-spacing`: mutable tickSpacing update
 * - `plugin` / `plugin-config`: Integral plugin state; fails closed (`inconsistent: true`) on unsupported config
 */
export function applyAlgebraEvent(
  draft: AlgebraTrackedState,
  event: AlgebraPoolEvent,
  log: StateLog,
): AlgebraTrackedState {
  switch (event.kind) {
    case "swap": {
      let { feeZto, feeOtz } = draft;
      if (event.overrideFee !== undefined && event.overrideFee > 0) {
        const effectiveFee = event.overrideFee + (event.pluginFee ?? 0);
        if (event.zeroForOne === true) feeZto = effectiveFee;
        else if (event.zeroForOne === false) feeOtz = effectiveFee;
      }
      return {
        ...draft,
        sqrtPriceX96: event.sqrtPriceX96,
        tick: event.tick,
        liquidity: event.liquidity,
        feeZto,
        feeOtz,
        blockNumber: log.blockNumber,
      };
    }
    case "liquidity":
      return applyLiquidityDelta(draft, event, log.blockNumber);
    case "fee":
      return {
        ...draft,
        feeZto: event.feeZto,
        feeOtz: event.feeOtz,
        blockNumber: log.blockNumber,
      };
    case "tick-spacing":
      return {
        ...draft,
        tickSpacing: event.tickSpacing,
        blockNumber: log.blockNumber,
      };
    case "plugin":
      return {
        ...draft,
        plugin: event.plugin,
        blockNumber: log.blockNumber,
      };
    case "plugin-config":
      if (!isSupportedIntegralPluginConfig(event.pluginConfig)) {
        return { ...draft, pluginConfig: event.pluginConfig, band: undefined, inconsistent: true, blockNumber: log.blockNumber };
      }
      return {
        ...draft,
        pluginConfig: event.pluginConfig,
        blockNumber: log.blockNumber,
      };
  }
}
