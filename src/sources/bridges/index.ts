import type { NormalizedChain } from "@/types/chains";
import { BRIDGES_SOURCE_ID, type TokenEntry, type TokenSource } from "../types";
import { bridgeTokenEntries, parseBridgeTokens } from "./parse";
import { bridgeTokensKey, readBridgeTokens } from "./read";

const TEN_MINUTES = 600_000;

/**
 * D67: every token the bridges of dex-cex-arb carry on the chain, as targets, whether or not an
 * exchange lists it there: the scanner also trades what only a bridge ties to an exchange. Read
 * from the cex Redis, where that project keeps the list.
 */
export class BridgeTokenSource implements TokenSource {
  readonly id = BRIDGES_SOURCE_ID;
  readonly refreshMs = TEN_MINUTES;
  private readonly url: string;
  private readonly log: Pick<Console, "info">;
  private reported: string | undefined;

  constructor(url: string, log: Pick<Console, "info"> = console) {
    this.url = url;
    this.log = log;
  }

  async fetch(chain: NormalizedChain): Promise<TokenEntry[]> {
    const json = await readBridgeTokens(this.url, chain);
    if (json === null) throw new Error(`no bridge tokens at ${bridgeTokensKey(chain)}`);
    const { tokens, badAddresses } = parseBridgeTokens(json, chain);

    const counts = `${tokens.length} bridge tokens, ${badAddresses} bad addresses skipped`;
    if (counts !== this.reported) this.log.info(`[bridges] ${chain}: ${counts}`);
    this.reported = counts;
    return bridgeTokenEntries(tokens, chain);
  }
}
