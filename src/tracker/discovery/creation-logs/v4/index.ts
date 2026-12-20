import type { DiscoveryDeployment } from "../../targets";
import type { RegistryRecord } from "../../types";
import type { CreationLog, DecodedCreation } from "../shared";
import { decodeInitialize, type checkedPoolKey } from "./initialize";

export function decodeV4Creation(deployment: DiscoveryDeployment, log: CreationLog): DecodedCreation {
  return { record: v4PoolRecord(deployment, decodeInitialize(log, deployment.creationEvent.event), log.blockNumber) };
}

export function v4PoolRecord(deployment: DiscoveryDeployment, key: ReturnType<typeof checkedPoolKey>, createdBlock: bigint): RegistryRecord {
  return { ...deployment.target, family: "v4", ...key, createdBlock, source: "logs" };
}
