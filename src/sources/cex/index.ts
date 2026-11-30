import type { NormalizedChain } from "@/types/chains";
import { CEX_SOURCE_ID, type TokenEntry, type TokenSource } from "../types";
import { cexTokenEntries, parseCexTokens } from "./parse";
import { readCexChainRows } from "./read";

const TEN_MINUTES = 600_000;

/**
 * The tokens every exchange of the CEX project lists, as targets, out of that project's Redis on
 * the same VPS. Read-only, and polled: cex announces changes, but listings move slowly, and a full
 * read needs no memory of what was missed.
 */
export class CexTokenSource implements TokenSource {
  readonly id = CEX_SOURCE_ID;
  readonly refreshMs = TEN_MINUTES;
  private readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  async fetch(chain: NormalizedChain): Promise<TokenEntry[]> {
    return cexTokenEntries(parseCexTokens(await readCexChainRows(this.url), chain).tokens, chain);
  }
}
