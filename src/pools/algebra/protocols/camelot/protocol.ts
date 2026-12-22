import {
  ALGEBRA_FACTORY_POOL_EVENT,
  ALGEBRA_INTEGRAL_BURN_EVENT,
  ALGEBRA_INTEGRAL_FEE_EVENT,
  ALGEBRA_INTEGRAL_PLUGIN_CONFIG_EVENT,
  ALGEBRA_INTEGRAL_PLUGIN_EVENT,
  ALGEBRA_INTEGRAL_SWAP_EVENT,
  ALGEBRA_MINT_EVENT,
  ALGEBRA_TICK_SPACING_EVENT,
  ALGEBRA_V19_BURN_EVENT,
  ALGEBRA_V19_FEE_EVENT,
  ALGEBRA_V19_SWAP_EVENT,
  decodeAlgebraIntegralBurn,
  decodeAlgebraIntegralFee,
  decodeAlgebraIntegralPlugin,
  decodeAlgebraIntegralPluginConfig,
  decodeAlgebraIntegralSwap,
  decodeAlgebraMint,
  decodeAlgebraPoolCreated,
  decodeAlgebraTickSpacing,
  decodeAlgebraV19Burn,
  decodeAlgebraV19Fee,
  decodeAlgebraV19Swap,
} from "../../core/events";
import { deriveAlgebraPoolAddress } from "../create2";
import type { AlgebraProtocol } from "../protocol";
import { CAMELOT_V3_ARBITRUM, CAMELOT_V4_ARBITRUM } from "./chains/arbitrum";

export const CAMELOT_V3: AlgebraProtocol = {
  id: "camelot-v3",
  name: "Camelot V3",
  variant: "v1.9",
  tickStepMode: "raw-bitmap",
  deployments: {
    ARBITRUM: CAMELOT_V3_ARBITRUM,
  },
  creationEvent: ALGEBRA_FACTORY_POOL_EVENT,
  stateEvents: [
    { event: ALGEBRA_V19_SWAP_EVENT, decode: decodeAlgebraV19Swap },
    { event: ALGEBRA_MINT_EVENT, decode: decodeAlgebraMint },
    { event: ALGEBRA_V19_BURN_EVENT, decode: decodeAlgebraV19Burn },
    { event: ALGEBRA_V19_FEE_EVENT, decode: decodeAlgebraV19Fee },
    { event: ALGEBRA_TICK_SPACING_EVENT, decode: decodeAlgebraTickSpacing },
  ],
  decodePoolCreated: decodeAlgebraPoolCreated,
  poolAddress: (deployment, tokenA, tokenB) =>
    deriveAlgebraPoolAddress(deployment.poolDeployer, deployment.initCodeHash, tokenA, tokenB),
};

export const CAMELOT_V4: AlgebraProtocol = {
  id: "camelot-v4",
  name: "Camelot V4",
  variant: "integral",
  tickStepMode: "linked-list",
  deployments: {
    ARBITRUM: CAMELOT_V4_ARBITRUM,
  },
  creationEvent: ALGEBRA_FACTORY_POOL_EVENT,
  stateEvents: [
    { event: ALGEBRA_INTEGRAL_SWAP_EVENT, decode: decodeAlgebraIntegralSwap },
    { event: ALGEBRA_MINT_EVENT, decode: decodeAlgebraMint },
    { event: ALGEBRA_INTEGRAL_BURN_EVENT, decode: decodeAlgebraIntegralBurn },
    { event: ALGEBRA_INTEGRAL_FEE_EVENT, decode: decodeAlgebraIntegralFee },
    { event: ALGEBRA_TICK_SPACING_EVENT, decode: decodeAlgebraTickSpacing },
    { event: ALGEBRA_INTEGRAL_PLUGIN_EVENT, decode: decodeAlgebraIntegralPlugin },
    { event: ALGEBRA_INTEGRAL_PLUGIN_CONFIG_EVENT, decode: decodeAlgebraIntegralPluginConfig },
  ],
  decodePoolCreated: decodeAlgebraPoolCreated,
  poolAddress: (deployment, tokenA, tokenB) =>
    deriveAlgebraPoolAddress(deployment.poolDeployer, deployment.initCodeHash, tokenA, tokenB),
};
