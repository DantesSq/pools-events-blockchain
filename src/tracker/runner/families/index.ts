import { stateFamilies } from "../state-families";
import { AlgebraRunner } from "./algebra";
import type { FamilyReportFields, FamilyRunner, FamilyRunners, FamilyRunnersOptions } from "./types";
import { V2Runner } from "./v2";
import { V3Runner } from "./v3";
import { V4Runner } from "./v4";

export {
  describeWaiting,
  type FamilyPublishOptions,
  type FamilyReportFields,
  type FamilyRunner,
  type FamilyRunners,
  type FamilyRunnersOptions,
  type FamilyStepResult,
  type OnProcessedHook,
} from "./types";

export class ActiveFamilyRunners implements FamilyRunners {
  readonly list: readonly FamilyRunner[];
  private readonly v2: V2Runner | undefined;
  private readonly v4: readonly V4Runner[];
  private readonly v3: V3Runner | undefined;
  private readonly algebra: AlgebraRunner | undefined;

  constructor(args: FamilyRunnersOptions) {
    const { options, ...deps } = args;
    const families = stateFamilies(deps.config.chain, options);
    if (families.missing.length > 0) {
      console.log(`[tracker] ${deps.config.chain}: no ${families.missing.join(" or ")} deployment is registered, not tracked`);
    }

    this.v2 = families.v2 ? new V2Runner(deps) : undefined;
    this.v4 = families.v4.map((deployment) => new V4Runner(deps, deployment));
    this.v3 = families.v3 ? new V3Runner(deps) : undefined;
    this.algebra = families.algebra ? new AlgebraRunner(deps) : undefined;
    this.list = [
      ...(this.v2 ? [this.v2] : []),
      ...this.v4,
      ...(this.v3 ? [this.v3] : []),
      ...(this.algebra ? [this.algebra] : []),
    ];
  }

  checkpointAll(): void {
    for (const runner of this.list) runner.checkpointNow();
  }

  reportFields(): FamilyReportFields {
    const v4 = this.v4.map((runner) => runner.report());
    return {
      ...(this.v2?.report() ?? { lastStep: undefined, finalCheckpoint: undefined }),
      lastV4Steps: v4.flatMap(({ lastV4Step }) => (lastV4Step ? [lastV4Step] : [])),
      finalV4Checkpoints: v4.flatMap(({ finalV4Checkpoint }) => (finalV4Checkpoint ? [finalV4Checkpoint] : [])),
      ...(this.v3?.report() ?? { lastV3Step: undefined, finalV3Checkpoint: undefined }),
      ...(this.algebra?.report() ?? { lastAlgebraStep: undefined, finalAlgebraCheckpoint: undefined }),
    };
  }
}
