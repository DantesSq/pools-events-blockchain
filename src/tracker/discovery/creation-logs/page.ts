import type { BlockInterval } from "../../logs/intervals";
import type { DiscoveryDeployment } from "../targets";
import { decodeCreationLog } from "./index";
import type { CreationLog, DecodedCreation } from "./shared";

/** One deployment's logs of one page, in chain order; a log failing any check is counted and logged, never kept. */
export function decodeCreationPage(
  deployment: DiscoveryDeployment,
  page: BlockInterval & { logs: readonly CreationLog[] },
  log: Pick<Console, "warn">,
  label: string,
): { decoded: DecodedCreation[]; rejected: number } {
  const decoded: DecodedCreation[] = [];
  const positions = new Set<string>();
  const pools = new Set<string>();
  const hashes = new Map<bigint, string>();
  let rejected = 0;
  const ordered = [...page.logs].sort((a, b) => a.blockNumber < b.blockNumber ? -1
    : a.blockNumber > b.blockNumber ? 1 : a.logIndex - b.logIndex);
  for (const entry of ordered) {
    try {
      if (entry.blockNumber < page.from || entry.blockNumber > page.to) throw new Error("Log outside its page");
      const creation = decodeCreationLog(deployment, entry);
      const position = `${entry.blockNumber}:${entry.logIndex}`;
      if (positions.has(position) || pools.has(creation.record.poolId)) throw new Error("Duplicate creation log");
      if (hashes.has(entry.blockNumber) && hashes.get(entry.blockNumber) !== entry.blockHash) {
        throw new Error("Conflicting hashes for one creation block");
      }
      positions.add(position);
      pools.add(creation.record.poolId);
      hashes.set(entry.blockNumber, entry.blockHash);
      decoded.push(creation);
    } catch (error) {
      rejected++;
      log.warn(`[discovery] ${label}: REJECTED ${entry.transactionHash}:${entry.logIndex}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { decoded, rejected };
}
