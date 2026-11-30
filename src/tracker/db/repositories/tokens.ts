import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { TokenMetadata } from "../../tokens/read";
import type { TrackerDb } from "../open";

/** Only tokens that answered are stored; the trust columns of a row belong to the simulation, not to this. */
export function listTokens(db: TrackerDb, chain: NormalizedChain): Map<Address, TokenMetadata> {
  const rows = db
    .query<{ address: Address; decimals: number; symbol: string | null }, [string]>(
      "SELECT address, decimals, symbol FROM tokens WHERE chain = ? AND decimals IS NOT NULL"
    )
    .all(chain);
  return new Map(rows.map(({ address, decimals, symbol }) => [address, { decimals, symbol }]));
}

export function storeTokens(db: TrackerDb, chain: NormalizedChain, tokens: ReadonlyMap<Address, TokenMetadata>): void {
  const store = db.query(
    "INSERT INTO tokens (chain, address, decimals, symbol) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (chain, address) DO UPDATE SET decimals = excluded.decimals, symbol = excluded.symbol"
  );
  db.transaction(() => {
    for (const [address, { decimals, symbol }] of tokens) store.run(chain, address, decimals, symbol);
  })();
}
