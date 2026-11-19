import { toEventSelector } from "viem";
import type { DiscoveryDeployment } from "../targets";
import { normalizeAddress, type CreationLog } from "./shared";

export function checkMinedCreationLog(log: CreationLog): void {
  if (log.removed || typeof log.blockNumber !== "bigint" || log.blockNumber < 0n ||
    !log.blockHash || !log.transactionHash || !Number.isSafeInteger(log.logIndex) || log.logIndex < 0 ||
    !Number.isSafeInteger(log.transactionIndex) || log.transactionIndex < 0) {
    throw new Error("Creation log is not a valid mined log");
  }
}

export function checkCreationEnvelope(deployment: DiscoveryDeployment, log: CreationLog): void {
  const { target, creationEvent, deployBlock } = deployment;
  if (normalizeAddress(log.address) !== target.sourceAddress || log.topics[0] !== toEventSelector(creationEvent.event)) {
    throw new Error("Creation log does not match its deployment and event");
  }
  checkMinedCreationLog(log);
  if (log.blockNumber < deployBlock) throw new Error("Creation log predates its deployment");
}
