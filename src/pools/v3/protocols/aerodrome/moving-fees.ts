import type { V3MovingFees } from "../protocol";
import { SLIPSTREAM_MODULE_GAS, slipstreamDescribes, slipstreamFeeKind, slipstreamPoolCalls, slipstreamVenueCalls } from "./fees";
import { SLIPSTREAM_HOOK_GAS, slipstreamHookDescribes, slipstreamHookFeeKind, slipstreamHookPoolCalls, slipstreamHookVenueCalls } from "./hook-fees";

/** A deployment that registers swap hooks is of the hook generation (`hook-fees.ts`), the others ask a fee module (`fees.ts`). */
export const SLIPSTREAM_MOVING_FEES: V3MovingFees = {
  venueCalls: (deployment) => (deployment.swapHooks ? slipstreamHookVenueCalls(deployment) : slipstreamVenueCalls(deployment)),
  poolCalls: (deployment, pool) => (deployment.swapHooks ? slipstreamHookPoolCalls(deployment, pool) : slipstreamPoolCalls(deployment, pool)),
  describes: (deployment, venueAnswers) => (deployment.swapHooks ? slipstreamHookDescribes(deployment, venueAnswers) : slipstreamDescribes(deployment, venueAnswers)),
  kind: (deployment, venueAnswers, poolAnswers) =>
    deployment.swapHooks ? slipstreamHookFeeKind(deployment, venueAnswers, poolAnswers) : slipstreamFeeKind(deployment, venueAnswers, poolAnswers),
  gas: (deployment) => (deployment.swapHooks ? SLIPSTREAM_HOOK_GAS : SLIPSTREAM_MODULE_GAS),
};
