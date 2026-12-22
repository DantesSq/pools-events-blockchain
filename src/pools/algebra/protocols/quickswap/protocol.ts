import {
  ALGEBRA_FACTORY_POOL_EVENT,
  ALGEBRA_INTEGRAL_FEE_EVENT,
  ALGEBRA_MINT_EVENT,
  ALGEBRA_TICK_SPACING_EVENT,
  ALGEBRA_V19_BURN_EVENT,
  ALGEBRA_V19_SWAP_EVENT,
  decodeAlgebraIntegralFee,
  decodeAlgebraMint,
  decodeAlgebraPoolCreated,
  decodeAlgebraTickSpacing,
  decodeAlgebraV19Burn,
  decodeAlgebraV19Swap,
} from "../../core/events";
import { deriveAlgebraPoolAddress } from "../create2";
import type { AlgebraProtocol } from "../protocol";
import { QUICKSWAP_V3_POLYGON } from "./chains/polygon";

/**
 * QuickSwap V3 (Algebra v1.8): single-fee `globalState()`, `Fee(uint16)` event,
 * canonical V3 `Swap`/`Mint`/`Burn`, and compressed `tickTable(int16)`.
 */
export const QUICKSWAP_V3: AlgebraProtocol = {
  id: "quickswap-v3",
  name: "QuickSwap V3",
  variant: "v1.8",
  tickStepMode: "compressed",
  deployments: {
    POLYGON: QUICKSWAP_V3_POLYGON,
  },
  creationEvent: ALGEBRA_FACTORY_POOL_EVENT,
  stateEvents: [
    { event: ALGEBRA_V19_SWAP_EVENT, decode: decodeAlgebraV19Swap },
    { event: ALGEBRA_MINT_EVENT, decode: decodeAlgebraMint },
    { event: ALGEBRA_V19_BURN_EVENT, decode: decodeAlgebraV19Burn },
    { event: ALGEBRA_INTEGRAL_FEE_EVENT, decode: decodeAlgebraIntegralFee },
    { event: ALGEBRA_TICK_SPACING_EVENT, decode: decodeAlgebraTickSpacing },
  ],
  decodePoolCreated: decodeAlgebraPoolCreated,
  poolAddress: (deployment, tokenA, tokenB) =>
    deriveAlgebraPoolAddress(deployment.poolDeployer, deployment.initCodeHash, tokenA, tokenB),
};
