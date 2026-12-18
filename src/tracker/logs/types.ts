import type { Hash, Log } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { BlockRef } from "../discovery/types";
import type { LogRangeRequest } from "./get-logs";
import type { BlockInterval } from "./intervals";

export type LogPage = {
  from: bigint;
  to: bigint;
  logs: Log<bigint, number, false>[];
  /** Block `to`'s hash, set when the page is known to be that fork's logs: one block read by its hash, or journaled blocks a tip range read holds. */
  blockHash?: Hash;
};
/** `timestamp` (unix seconds) is on the head tracker's headers; one read only to check a hash leaves it out. */
export type BlockHeader = Readonly<BlockRef & { parentHash: Hash; timestamp?: bigint }>;

/** One page per call; the caller loops, starting each request at the previous page's `to + 1`. */
export interface LogSource {
  readonly chain: NormalizedChain;
  /** Logs from `fromBlock` on: the page starts there and may stop before `toBlock`. */
  page(request: LogRangeRequest): Promise<LogPage>;
}

export type HeadUpdate =
  | { kind: "initialized"; head: BlockHeader }
  | { kind: "unchanged"; head: BlockHeader }
  | { kind: "behind"; head: BlockHeader; observed: BlockHeader }
  | { kind: "pending-confirmation"; head: BlockHeader; observed: BlockHeader }
  | { kind: "advanced"; previous: BlockHeader; head: BlockHeader; range: BlockInterval }
  | {
      kind: "reorg";
      previous: BlockHeader;
      head: BlockHeader;
      ancestor: BlockHeader;
      range: BlockInterval;
      removed: readonly BlockHeader[];
      // On a large gap this contains only the rebuilt journal tail; replay the complete range.
      added: readonly BlockHeader[];
    }
  | {
      kind: "recovery-required";
      head: BlockHeader;
      observed: BlockHeader;
      reason: "no-common-ancestor";
    };
