import type { AbiEvent, Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type {
  AlgebraDeployment,
  AlgebraEventLog,
  AlgebraPoolCreated,
  AlgebraPoolEvent,
  AlgebraVariant,
} from "../core/types";

export type AlgebraStateEventSpec = {
  readonly event: AbiEvent;
  readonly decode: (log: AlgebraEventLog) => AlgebraPoolEvent;
};

export interface AlgebraProtocol {
  readonly id: string;
  readonly name: string;
  readonly variant: AlgebraVariant;
  /** How `walkExactInput` steps between ticks: `"compressed"` (v1.8), `"raw-bitmap"` (v1.9), or `"linked-list"` (Integral). */
  readonly tickStepMode: "compressed" | "raw-bitmap" | "linked-list";
  readonly deployments: Partial<Record<NormalizedChain, AlgebraDeployment>>;
  readonly creationEvent: AbiEvent;
  readonly stateEvents: readonly AlgebraStateEventSpec[];
  decodePoolCreated(log: AlgebraEventLog): AlgebraPoolCreated;
  poolAddress(deployment: AlgebraDeployment, tokenA: Address, tokenB: Address): Address;
}

export interface AlgebraVenue {
  readonly protocol: AlgebraProtocol;
  readonly deployment: AlgebraDeployment;
}
