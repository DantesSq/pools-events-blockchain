import type { Address } from "viem";
import type { Route } from "./routes";

export type Gate = { floorUsd: number; perTarget: number };
export type GateOutcome = { connectors: Set<Address>; targets: number; helped: number };

/**
 * D20's gate: a candidate qualifies for a target when its hub pools are at least `floorUsd` deep,
 * and each target keeps its `perTarget` deepest routes. `helped` counts the targets whose own hub
 * pools are shallower than the floor and that gain a route at least that deep.
 */
export function applyGate(routes: readonly Route[], direct: ReadonlyMap<Address, number>, gate: Gate): GateOutcome {
  const byTarget = new Map<Address, Route[]>();
  for (const route of routes) {
    if (route.hubLinkUsd < gate.floorUsd) continue;
    byTarget.set(route.target, [...byTarget.get(route.target) ?? [], route]);
  }
  const connectors = new Set<Address>();
  let helped = 0;
  for (const [target, qualified] of byTarget) {
    const kept = qualified.sort((a, b) => b.depthUsd - a.depthUsd).slice(0, gate.perTarget);
    for (const { connector } of kept) connectors.add(connector);
    if ((direct.get(target) ?? 0) < gate.floorUsd && kept[0]!.depthUsd >= gate.floorUsd) helped++;
  }
  return { connectors, targets: byTarget.size, helped };
}
