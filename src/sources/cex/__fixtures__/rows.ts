import fixture from "./chain-rows.json";
import { CEX_CHAIN_KEY_PREFIX, type CexChainRow } from "../parse";

/** One row as cex publishes it: the asset's `{EX}:{BASE}` becomes the key's `{EX}_{BASE}`. */
export function chainRow(assetId: string, networks: unknown, receivedAt = fixture.receivedAt): CexChainRow {
  return {
    key: CEX_CHAIN_KEY_PREFIX + assetId.replace(":", "_"),
    value: JSON.stringify({ assetId, networks, receivedAt, version: 1, source: "live" }),
  };
}

export const RECORDED_ROWS: CexChainRow[] = fixture.assets.map(({ assetId, networks }) => chainRow(assetId, networks));
export const RECORDED_AT = fixture.receivedAt;
