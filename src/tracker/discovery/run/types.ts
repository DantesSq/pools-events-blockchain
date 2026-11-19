import type { TrackerDb } from "../../db/open";
import type { BlockInterval } from "../../logs/intervals";
import type { DiscoveryTarget } from "../flavours";
import type { BlockRef, DiscoverySource } from "../types";

export type DiscoveryRunOptions = {
  db: TrackerDb;
  source: DiscoverySource;
  target: DiscoveryTarget;
  deployBlock: bigint;
  rescan?: boolean;
  onPage?: (progress: { pages: number; seen: number; cursor: string }) => void;
  // Failed final verification keeps the pin parked; already validated log pages remain covered.
  verify?: (pin: BlockRef) => Promise<boolean>;
  log?: Pick<Console, "warn">;
};

export type DiscoveryRunResult = {
  status: "completed" | "up-to-date" | "incomplete" | "unverified";
  pin: BlockRef;
  from: bigint;
  resumed: boolean;
  pages: number;
  seen: number;
  inserted: number;
  rejected: number;
  flagged: number;
};

export type PreparedRun = {
  pin: BlockRef;
  parked: BlockRef | null;
  gaps: BlockInterval[];
  coverageStream: string;
  logCoverageStream: string;
  pinStream: string;
  result: DiscoveryRunResult;
};
