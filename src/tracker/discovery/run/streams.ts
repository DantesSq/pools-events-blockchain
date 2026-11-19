import type { DiscoveryTarget } from "../flavours";

export const discoveryStreamId = (target: DiscoveryTarget) =>
  `discovery:${target.family}:${target.sourceAddress}`;

// Subgraph coverage must not satisfy a request to verify the same blocks through logs.
export const discoveryLogStreamId = (target: DiscoveryTarget) => `${discoveryStreamId(target)}:logs`;

export const discoveryPinStreamId = (target: DiscoveryTarget, sourceId: string) =>
  `${discoveryStreamId(target)}:pin:${sourceId}`;
