import type { BlockRef } from "../../discovery/types";
import type { BlockHeader, LogPage } from "../../logs/types";
import { PageValidationError, prepareStatePage } from "../prepare-page";
import { copyBlockRef } from "../undo-journal";

export function prepareApplication(page: LogPage, end: BlockRef, headers: readonly BlockHeader[]) {
  const range = { from: page.from, to: page.to };
  const cursor = copyBlockRef(end);
  if (cursor.number !== range.to) {
    throw new PageValidationError("range", "State page end reference does not match its range");
  }
  const witness = headers.find((header) => header.number === cursor.number);
  if (witness && witness.hash.toLowerCase() !== cursor.hash) {
    throw new PageValidationError("journal-mismatch", "State page end reference disagrees with the journal");
  }
  const logs = prepareStatePage(page, range, headers);
  for (const log of logs) {
    if (log.blockNumber === cursor.number && log.blockHash.toLowerCase() !== cursor.hash) {
      throw new PageValidationError("journal-mismatch", "State log disagrees with the page end reference", log);
    }
  }
  return { range, cursor, logs };
}

export function* groupForUndo(logs: LogPage["logs"], floor: bigint) {
  let index = 0;
  while (index < logs.length) {
    const first = logs[index]!.blockNumber;
    // An old catch-up prefix needs one draft, not a before-image for every historical block.
    const number = first <= floor ? floor : first;
    const start = index++;
    while (index < logs.length && logs[index]!.blockNumber <= number) index++;
    yield { number, logs: logs.slice(start, index) };
  }
}
