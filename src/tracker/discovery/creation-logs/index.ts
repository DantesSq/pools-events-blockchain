import type { DiscoveryDeployment } from "../targets";
import { checkCreationEnvelope } from "./envelope";
import { assertNever, type CreationLog, type DecodedCreation } from "./shared";
import { decodeV2Creation } from "./v2";
import { decodeV3Creation } from "./v3";
import { decodeV4Creation } from "./v4";
import { decodeAlgebraCreation } from "./algebra";

export type { DecodedCreation } from "./shared";

export function decodeCreationLog(deployment: DiscoveryDeployment, log: CreationLog): DecodedCreation {
  checkCreationEnvelope(deployment, log);
  const { family } = deployment.target;
  switch (family) {
    case "v2": return decodeV2Creation(deployment, log);
    case "v4": return decodeV4Creation(deployment, log);
    case "v3": return decodeV3Creation(deployment, log);
    case "algebra": return decodeAlgebraCreation(deployment, log);
    default: return assertNever(family);
  }
}
