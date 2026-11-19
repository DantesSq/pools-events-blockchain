import type { ChainConfig } from "@/chains/types";
import type { HeadUpdate } from "../logs/types";

/**
 * Discovery only writes behind its confirmation horizon; deeper forks require coverage review.
 * It runs when the journal changed: a head that stands still has no new confirmed block to read.
 */
export function discoveryReady(update: HeadUpdate, config: Pick<ChainConfig, "discoveryConfirmations">): boolean {
  if (update.kind === "recovery-required" || update.kind === "reorg" &&
    update.previous.number - update.ancestor.number > BigInt(config.discoveryConfirmations)) {
    throw new Error("Discovery coverage needs review after a reorg beyond its confirmation horizon");
  }
  return update.kind === "initialized" || update.kind === "advanced" || update.kind === "reorg";
}
