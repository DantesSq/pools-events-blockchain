import type { NormalizedChain } from "@/types/chains";
import { allV2Venues } from "@/pools/v2/protocols/registry";
import { allV4Venues } from "@/pools/v4/protocols/registry";

export function earliestV2Deployment(chain: NormalizedChain) {
  const venues = allV2Venues().filter((venue) => venue.deployment.chain === chain && venue.protocol.flavor === "univ2");
  const earliest = venues.reduce<typeof venues[number] | undefined>((first, venue) =>
    !first || venue.deployment.deployBlock < first.deployment.deployBlock ? venue : first, undefined);
  if (!earliest) throw new Error(`No registered UniV2 deployment on ${chain}`);
  return earliest;
}

export function earliestV4Deployment(chain: NormalizedChain) {
  const venues = allV4Venues().filter((venue) => venue.deployment.chain === chain);
  const earliest = venues.reduce<typeof venues[number] | undefined>((first, venue) =>
    !first || venue.deployment.deployBlock < first.deployment.deployBlock ? venue : first, undefined);
  if (!earliest) throw new Error(`No registered V4 deployment on ${chain}`);
  return earliest;
}
