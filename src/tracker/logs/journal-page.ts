import { RpcError, type RpcErrorKind } from "../providers/errors";
import { PageValidationError, prepareStatePage, type PageValidationReason } from "../state/prepare-page";
import type { BlockInterval } from "./intervals";
import type { BlockHeader, LogPage } from "./types";

const errorKinds = {
  range: "invalid-request",
  "journal-mismatch": "journal-mismatch",
  malformed: "invalid-response",
  inconsistent: "invalid-response",
} as const satisfies Record<PageValidationReason, RpcErrorKind>;

/**
 * A page checked against the head journal, run inside the provider's operation so a rejected page
 * fails over before it is returned. After a journal mismatch, head-moved tells the caller to poll and
 * handle any rollback first.
 */
export function prepareJournalPage(page: LogPage, expected: BlockInterval, journal: readonly BlockHeader[]): LogPage["logs"] {
  try {
    return prepareStatePage(page, expected, journal);
  } catch (error) {
    if (!(error instanceof PageValidationError)) throw error;
    throw new RpcError(error.message, { method: "eth_getLogs", knownKind: errorKinds[error.reason], cause: error });
  }
}
