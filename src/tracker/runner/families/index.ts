import { stateFamilies } from "../state-families";
import { createAlgebraRunner } from "./algebra";
import type { CreateFamilyRunnersOptions, FamilyRunner, FamilyRunners } from "./types";
import { createV2Runner } from "./v2";
import { createV3Runner } from "./v3";
import { createV4Runners } from "./v4";

export {
  describeWaiting,
  type CreateFamilyRunnersOptions,
  type FamilyPublishOptions,
  type FamilyReportFields,
  type FamilyRunner,
  type FamilyRunners,
  type FamilyStepResult,
  type OnProcessedHook,
} from "./types";

/**
 * Constructs the active family workflows for a full-mode run (v2 plus each registered & enabled
 * CLMM family) wrapped behind a uniform `FamilyRunner` list.
 */
export function createFamilyRunners(args: CreateFamilyRunnersOptions): FamilyRunners {
  const { options, ...deps } = args;
  const families = stateFamilies(deps.config.chain, options);
  if (families.missing.length > 0) {
    console.log(`[tracker] ${deps.config.chain}: no ${families.missing.join(" or ")} deployment is registered, not tracked`);
  }

  const v2 = createV2Runner(deps);
  const v4 = createV4Runners(deps, families.v4);
  const v3 = families.v3 ? createV3Runner(deps) : undefined;
  const algebra = families.algebra ? createAlgebraRunner(deps) : undefined;

  const list: FamilyRunner[] = [
    v2.runner,
    ...v4.runners,
    ...(v3 ? [v3.runner] : []),
    ...(algebra ? [algebra.runner] : []),
  ];

  return {
    list,
    checkpointAll() {
      for (const runner of list) runner.checkpointNow();
    },
    reportFields() {
      return {
        ...v2.report(),
        ...v4.report(),
        ...(v3 ? v3.report() : { lastV3Step: undefined, finalV3Checkpoint: undefined }),
        ...(algebra ? algebra.report() : { lastAlgebraStep: undefined, finalAlgebraCheckpoint: undefined }),
      };
    },
  };
}
