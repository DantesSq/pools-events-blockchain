import type { BlockInterval } from "../../logs/intervals";
import type { DiscoveryTarget } from "../flavours";
import type { DiscoveryPage } from "../types";

export function validateLogPage(page: DiscoveryPage, target: DiscoveryTarget, expected: BlockInterval): BlockInterval {
  const range = page.range;
  if (!range || range.from !== expected.from || range.to < range.from || range.to > expected.to) {
    throw new Error("Discovery page does not cover the next requested block range");
  }
  const ids = new Set<string>();
  for (const record of page.records) {
    if (record.chain !== target.chain || record.family !== target.family || record.protocol !== target.protocol ||
      record.sourceAddress !== target.sourceAddress || record.source !== "logs" || record.createdBlock === null ||
      record.createdBlock < range.from || record.createdBlock > range.to || ids.has(record.poolId)) {
      throw new Error("Invalid record in discovery page");
    }
    ids.add(record.poolId);
  }
  return range;
}
