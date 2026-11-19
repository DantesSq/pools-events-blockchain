import type { NormalizedChain } from "@/types/chains";
import type { LogRangeRequest } from "../get-logs";
import type { LogPage, LogSource } from "../types";

/** Serves fixture pages in order and records every request. */
export class ScriptedLogSource implements LogSource {
  readonly chain: NormalizedChain;
  readonly requests: LogRangeRequest[] = [];
  served = 0;
  private readonly pages: LogPage[];
  private index = 0;
  private lastFrom = -1n;

  constructor(pages: LogPage[], chain: NormalizedChain = "ETH") {
    this.pages = pages;
    this.chain = chain;
  }

  async page(request: LogRangeRequest): Promise<LogPage> {
    this.requests.push(request);
    // a request that does not move forward is a new run: it reads the fixture pages from the start again
    if (request.fromBlock <= this.lastFrom) this.index = 0;
    this.lastFrom = request.fromBlock;
    const page = this.pages[this.index++];
    if (!page) throw new Error("No more fixture pages");
    this.served++;
    return page;
  }
}
