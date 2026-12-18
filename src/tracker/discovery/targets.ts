import type { AbiEvent } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { SubgraphRef } from "@/types/subgraph";
import { allV2Venues } from "@/pools/v2/protocols/registry";
import { INITIALIZE_EVENT } from "@/pools/v4/core/events";
import { allV4Venues } from "@/pools/v4/protocols/registry";
import type { DiscoveryTarget } from "./flavours";
import { allV3Venues } from "@/pools/v3/protocols/registry";

/**
 * Every deployment on a chain whose pools need discovering, in one family-neutral shape — read
 * straight from the protocol registries, so registering a fork is all it takes to enrol it.
 */
export interface DiscoveryDeployment {
  target: DiscoveryTarget & { family: "v2" | "v4" | "v3" };
  deployBlock: bigint;
  subgraph?: SubgraphRef;
  /** Emitted by `target.sourceAddress`, one log per pool; `poolIdArg` names the decoded arg holding the pool's id. */
  creationEvent: { event: AbiEvent; poolIdArg: "pair" | "id" | "pool"};
}

const lower = (address: string) => address.toLowerCase() as `0x${string}`;

export function discoveryDeployments(
  chain: NormalizedChain,
): DiscoveryDeployment[] {

  const v2Venues = allV2Venues()
    .filter((venue) => venue.deployment.chain === chain)
    .map((venue) => ({
      target: {
        chain,
        family: "v2" as const,
        protocol: venue.protocol.id,
        sourceAddress: lower(venue.deployment.factory),
      },
      deployBlock: venue.deployment.deployBlock,
      subgraph: venue.deployment.subgraph,
      creationEvent: {
        event: venue.protocol.events.pairCreated,
        poolIdArg: venue.protocol.flavor === "solidly" ? ("pool" as const) : ("pair" as const),
      },
    }));


  const v4Venues = allV4Venues()
    .filter((venue) => venue.deployment.chain === chain)
    .map((venue) => ({
      target: {
        chain,
        family: "v4" as const,
        protocol: venue.protocol.id,
        sourceAddress: lower(venue.deployment.poolManager),
      },
      deployBlock: venue.deployment.deployBlock,
      subgraph: venue.deployment.subgraph,
      creationEvent: { event: INITIALIZE_EVENT, poolIdArg: "id" as const },
    }));

  const v3Venues = allV3Venues()
    .filter((venue) => venue.deployment.chain === chain)
    .map((venue) => ({
      target: {
        chain,
        family: "v3" as const,
        protocol: venue.protocol.id,
        sourceAddress: lower(venue.deployment.factory)
      },
      deployBlock: venue.deployment.deployBlock,
      subgraph: venue.deployment.subgraph,
      creationEvent: {event: venue.protocol.events.poolCreated, poolIdArg: "pool" as const}
    }));


  return [
    ...v2Venues,
    ...v3Venues,
    ...v4Venues,
  ];
}

export function findDiscoveryDeployment(
  chain: NormalizedChain,
  family: string,
  protocol: string,
): DiscoveryDeployment {
  const all = discoveryDeployments(chain);
  const found = all.find(
    (d) => d.target.family === family && d.target.protocol === protocol,
  );
  if (!found) {
    const known =
      all.map((d) => `${d.target.family} ${d.target.protocol}`).join(", ") ||
      "none";
    throw new Error(
      `no ${family} ${protocol} deployment on ${chain} — registered: ${known}`,
    );
  }
  return found;
}
