import { isAddress, type Address } from "viem";
import type { LogPage } from "../../logs/types";
import type { RegistryRecord } from "../types";

export type CreationLog = LogPage["logs"][number];
export type DecodedCreation = { record: RegistryRecord; pairCount?: bigint };

export function normalizeAddress(value: unknown): Address {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) throw new Error("Invalid creation address");
  return value.toLowerCase() as Address;
}

export function assertNever(value: never): never {
  throw new Error(`Unsupported creation decoder case: ${value}`);
}
