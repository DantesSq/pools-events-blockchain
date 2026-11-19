import type { DiscoveryDeployment } from "../../targets";
import type { CreationLog, DecodedCreation } from "../shared";
import { decodeInitialize } from "./initialize";

export function decodeV4Creation(deployment: DiscoveryDeployment, log: CreationLog): DecodedCreation {
  const { target, creationEvent } = deployment;
  return { record: {
    ...target, family: "v4", ...decodeInitialize(log, creationEvent.event),
    createdBlock: log.blockNumber, source: "logs",
  } };
}
