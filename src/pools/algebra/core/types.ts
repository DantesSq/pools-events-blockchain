import type { Address, Hex } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { SubgraphRef } from "@/types/subgraph";

/**
 * Algebra engine family variants:
 * - `"v1.8"` (Algebra 1.0–1.8 — QuickSwap V3 on Polygon): single `uint16 fee` in 7-field
 *   `globalState()`, canonical V3 `Swap`/`Mint`/`Burn` plus `Fee(uint16)` and `TickSpacing(int24)`,
 *   and COMPRESSED `tickTable(int16)` (`wordPos = Math.floor(tick / tickSpacing) >> 8`).
 * - `"v1.9"` (Algebra 1.9 — Camelot V3 on Arbitrum): directional fees `(feeZto, feeOtz)` in 8-field
 *   `globalState()`, canonical V3 `Swap`/`Mint`/`Burn` plus `Fee(uint16,uint16)` and
 *   `TickSpacing(int24)`, raw-tick bitmap (`tickTable(int16)` with word edges every 256 raw ticks).
 * - `"integral"` (Algebra Integral 1.2 — Camelot V4 on Arbitrum): plugin-enabled pool with
 *   `(lastFee, pluginConfig)` in 6-field `globalState()`, `fee()` + `plugin()` getters, Integral
 *   `Swap(..., overrideFee, pluginFee)`, `Burn(..., pluginFee)`, `Fee(uint16)`, `Plugin(address)`,
 *   `PluginConfig(uint8)`, raw-tick `tickTable` for snapshotting, and linked-list tick stepping.
 */
export type AlgebraVariant = "v1.8" | "v1.9" | "integral";

export interface AlgebraDeployment {
  readonly chain: NormalizedChain;
  readonly factory: Address;
  /** CREATE2 deployer contract (Algebra deploys pools from `poolDeployer`, not `factory`) */
  readonly poolDeployer: Address;
  readonly initCodeHash: Hex;
  readonly deployBlock: bigint;
  readonly quoter?: Address;
  readonly router?: Address;
  readonly positionManager?: Address;
  /** Integral only: factory that deploys the default pool plugin */
  readonly defaultPluginFactory?: Address;
  readonly subgraph?: SubgraphRef;
}

export interface AlgebraPoolCreated {
  token0: Address;
  token1: Address;
  pool: Address;
}

export type AlgebraEventLog = {
  readonly data: Hex;
  readonly topics: readonly Hex[];
};

export type AlgebraPoolEvent =
  | {
      kind: "swap";
      sqrtPriceX96: bigint;
      tick: number;
      liquidity: bigint;
      /** Integral only: true when amount0 > 0 (selling token0 for token1) */
      zeroForOne?: boolean;
      /** Integral only: non-zero when `beforeSwap` plugin overrode the pool fee for this direction */
      overrideFee?: number;
      /** Integral only: additional plugin fee in hundredths of a bip */
      pluginFee?: number;
    }
  | {
      kind: "liquidity";
      tickLower: number;
      tickUpper: number;
      liquidityDelta: bigint;
    }
  | {
      kind: "fee";
      feeZto: number;
      feeOtz: number;
    }
  | {
      kind: "tick-spacing";
      tickSpacing: number;
    }
  | {
      kind: "plugin";
      plugin: Address;
    }
  | {
      kind: "plugin-config";
      pluginConfig: number;
    };
