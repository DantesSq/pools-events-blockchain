import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import { MANUAL_SOURCE_ID, type TokenEntry, type TokenSource } from "../types";

/** The manual list for a chain lives beside this module: `src/sources/manual/tokens.<CHAIN>.json`. */
export const manualTokenFile = (chain: NormalizedChain) => join(import.meta.dir, `tokens.${chain}.json`);

/**
 * The hand-maintained list: one JSON file PER CHAIN, re-read on an interval.
 *
 * It is the only source allowed to say `hub` or `deny`, so it is where the quote assets and the
 * denylist live, alongside the handful of hand-picked targets.
 *
 *   {
 *     "allow": ["0x…", { "address": "0x…", "role": "hub" | "target", "symbol": "USDC", "stablecoin": true }],
 *     "deny":  ["0x…"]
 *   }
 *
 * A bare address in `allow` is a `target`. A HUB MUST USE THE OBJECT FORM — quote assets are
 * designated explicitly, never by default. `stablecoin` is optional and travels in the entry's
 * `meta`: a pair of two stablecoin hubs gets the narrow v4 tick band.
 *
 * Addresses may be written checksummed — they are lowercased here. `symbol` is a note for whoever
 * edits the file; nothing reads it as identity.
 *
 * AN EMPTIED FILE DOES NOT CLEAR THE LIST. The manager ignores an empty refresh from every source,
 * this one included, because "empty" and "the file got truncated" look the same. Removing the last
 * manual token means disabling the source in config.
 */

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function parseAddress(value: unknown, where: string): Address {
  if (typeof value !== "string" || !ADDRESS.test(value)) {
    throw new Error(`manual token file: ${where} is not an address: ${JSON.stringify(value)}`);
  }
  return value.toLowerCase() as Address;
}

export function createManualSource(options: {
  /** the file for ONE chain; `fetch` stamps every entry with the chain it is asked for */
  filePath: string;
  refreshMs?: number;
}): TokenSource {
  const { filePath, refreshMs = 60_000 } = options;

  return {
    id: MANUAL_SOURCE_ID,
    refreshMs,

    async fetch(chain: NormalizedChain): Promise<TokenEntry[]> {
      const file = JSON.parse(await readFile(filePath, "utf8")) as { allow?: unknown; deny?: unknown };
      if (!Array.isArray(file.allow) || !Array.isArray(file.deny)) {
        throw new Error(`manual token file ${filePath}: "allow" and "deny" must both be arrays`);
      }

      const entries: TokenEntry[] = [];
      file.allow.forEach((raw: unknown, i) => {
        if (typeof raw === "string") {
          entries.push({ chain, address: parseAddress(raw, `allow[${i}]`), role: "target" });
          return;
        }
        const item = (raw ?? {}) as { address?: unknown; role?: unknown; symbol?: unknown; stablecoin?: unknown };
        const address = parseAddress(item.address, `allow[${i}].address`);
        if (item.role !== "hub" && item.role !== "target") {
          throw new Error(`manual token file: allow[${i}].role must be "hub" or "target"`);
        }
        if (item.stablecoin !== undefined && typeof item.stablecoin !== "boolean") {
          throw new Error(`manual token file: allow[${i}].stablecoin must be true or false`);
        }
        const symbol = typeof item.symbol === "string" ? item.symbol : undefined;
        entries.push({
          chain, address, role: item.role,
          ...(symbol ? { symbol } : {}),
          ...(item.stablecoin ? { meta: { stablecoin: true } } : {}),
        });
      });
      file.deny.forEach((item, i) => {
        entries.push({ chain, address: parseAddress(item, `deny[${i}]`), role: "deny" });
      });
      return entries;
    },
  };
}
