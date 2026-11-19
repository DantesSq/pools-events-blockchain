import type { LogRangeRequest } from "../get-logs";
import type { LogPage, LogSource } from "../types";

/** Every page of a request, one call at a time; `pages` keeps what arrived before a failure. */
export async function readAll(source: LogSource, request: LogRangeRequest, pages: LogPage[] = []): Promise<LogPage[]> {
  let next = request.fromBlock;
  while (next <= request.toBlock) {
    const page = await source.page({ ...request, fromBlock: next });
    pages.push(page);
    next = page.to + 1n;
  }
  return pages;
}
