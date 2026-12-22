import type { AlgebraStepResult } from "../algebra/workflow";
import type { BlockHeader } from "../logs/types";
import type { V2StepResult } from "../v2/workflow";
import type { V3StepResult } from "../v3/workflow";
import type { V4StepResult } from "../v4/workflow";

/**
 * The block a step's stream stands at, when the step verified it as the head: only then is the
 * stream published, and not while it is filling, as readers would take the missing pools for gone.
 */
export function headReached(step: V2StepResult | V3StepResult | V4StepResult | AlgebraStepResult): BlockHeader | undefined {
  return step.kind === "polled" && step.poll.kind === "processed" && !step.filling ? step.poll.head : undefined;
}
