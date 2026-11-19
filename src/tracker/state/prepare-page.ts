import type { Log } from "viem";
import type { BlockInterval } from "../logs/intervals";
import type { BlockHeader, LogPage } from "../logs/types";

export type PageValidationReason = "range" | "journal-mismatch" | "malformed" | "inconsistent";

export class PageValidationError extends Error {
  readonly reason: PageValidationReason;
  readonly coordinates?: Partial<Pick<Log, "blockNumber" | "transactionIndex" | "logIndex">>;

  constructor(reason: PageValidationReason, message: string, log?: Log) {
    super(message);
    this.name = "PageValidationError";
    this.reason = reason;
    if (log) {
      this.coordinates = {
        blockNumber: log.blockNumber,
        transactionIndex: log.transactionIndex,
        logIndex: log.logIndex,
      };
    }
  }
}

/** Validate the entire page before a consumer applies any state changes or advances its cursor. */
export function prepareStatePage(
  page: LogPage,
  expected: BlockInterval,
  journal: readonly BlockHeader[]
): LogPage["logs"] {
  if (expected.from < 0n || expected.to < expected.from || page.from !== expected.from ||
    page.to < page.from || page.to > expected.to) {
    throw new PageValidationError("range", "State page does not cover the next requested block range");
  }

  const journalHashes = new Map(journal.map((header) => [header.number, header.hash.toLowerCase()]));

  for (const log of page.logs) {
    checkMinedLog(log);
    if (log.blockNumber < page.from || log.blockNumber > page.to) {
      throw new PageValidationError("inconsistent", "State log falls outside its page range", log);
    }

    const blockHash = log.blockHash.toLowerCase();
    const journalHash = journalHashes.get(log.blockNumber);
    // Older catch-up blocks may be outside the retained journal; absence is not a mismatch.
    if (journalHash !== undefined && journalHash !== blockHash) {
      throw new PageValidationError("journal-mismatch", "State log block hash disagrees with the journal", log);
    }
  }

  // Sorting by transactionIndex before logIndex lets the adjacent pass cross-check their order.
  const ordered = [...page.logs].sort(compareLogs);
  // A reused transaction hash can occupy nonadjacent positions, even after sorting.
  const transactions = new Map<string, { blockNumber: bigint; transactionIndex: number }>();
  for (let index = 0; index < ordered.length; index++) {
    const current = ordered[index]!;
    const transactionHash = current.transactionHash.toLowerCase();
    const transaction = transactions.get(transactionHash);
    if (transaction && (transaction.blockNumber !== current.blockNumber || transaction.transactionIndex !== current.transactionIndex)) {
      throw new PageValidationError("inconsistent", "State page assigns one transaction to different positions", current);
    }
    transactions.set(transactionHash, { blockNumber: current.blockNumber, transactionIndex: current.transactionIndex });

    const previous = ordered[index - 1];
    if (!previous || previous.blockNumber !== current.blockNumber) continue;
    if (previous.blockHash.toLowerCase() !== current.blockHash.toLowerCase()) {
      throw new PageValidationError("inconsistent", "State page contains conflicting hashes for one block", current);
    }
    if (previous.transactionIndex === current.transactionIndex &&
      previous.transactionHash.toLowerCase() !== transactionHash) {
      throw new PageValidationError("inconsistent", "State page assigns different transactions to one position", current);
    }
    if (previous.logIndex >= current.logIndex) {
      throw new PageValidationError("inconsistent", "State log indexes repeat or disagree with transaction order", current);
    }
  }
  return ordered;
}

function checkMinedLog(log: LogPage["logs"][number]): void {
  if (log.removed === true || typeof log.blockNumber !== "bigint" || log.blockNumber < 0n ||
    typeof log.blockHash !== "string" || !log.blockHash ||
    typeof log.transactionHash !== "string" || !log.transactionHash ||
    !Number.isSafeInteger(log.transactionIndex) || log.transactionIndex < 0 ||
    !Number.isSafeInteger(log.logIndex) || log.logIndex < 0) {
    throw new PageValidationError("malformed", "State log is not a valid mined log", log);
  }
}

function compareLogs(left: LogPage["logs"][number], right: LogPage["logs"][number]): number {
  if (left.blockNumber !== right.blockNumber) return left.blockNumber < right.blockNumber ? -1 : 1;
  if (left.transactionIndex !== right.transactionIndex) return left.transactionIndex < right.transactionIndex ? -1 : 1;
  return left.logIndex < right.logIndex ? -1 : left.logIndex > right.logIndex ? 1 : 0;
}
