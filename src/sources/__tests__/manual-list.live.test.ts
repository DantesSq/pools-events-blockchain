import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { erc20Abi } from "viem";
import { CHAINS } from "@/chains";
import { createRpcPool } from "@/tracker/providers/pool";
import { createManualSource, manualTokenFile } from "../manual";

/**
 * Every address in a chain's hand-edited token file is a real ERC20 ON THAT CHAIN, and where the
 * file carries a `symbol` note, the chain agrees with it.
 *
 * The symbol is never identity — but a note that says "USDC" next to an address whose contract
 * says something else means the ADDRESS is the typo, and a wrong hub address silently tracks the
 * wrong pools. `deny` entries are skipped: a denied token may well be a broken contract.
 *
 * Gate: TRACKER_LIVE=1. Runs for every chain that has both a `ChainConfig` and a token file.
 */

const LIVE = process.env.TRACKER_LIVE === "1";
const maybe = LIVE ? describe : describe.skip;

maybe("manual token lists — live", () => {
  // a chain can be configured before its list is written (BSC): nothing to check there yet
  for (const config of Object.values(CHAINS).filter((chain) => existsSync(manualTokenFile(chain.chain)))) {
    it(`${config.chain}: every allowed address is an ERC20 matching its symbol note`, async () => {
      const pool = createRpcPool({ config });
      const entries = await createManualSource({ filePath: manualTokenFile(config.chain) }).fetch(config.chain);
      const allowed = entries.filter((entry) => entry.role !== "deny");

      const results = await pool.use({ role: "state" }, (client) =>
        client.multicall({
          multicallAddress: config.multicall3,
          contracts: allowed.flatMap((entry) => [
            { address: entry.address, abi: erc20Abi, functionName: "decimals" } as const,
            { address: entry.address, abi: erc20Abi, functionName: "symbol" } as const,
          ]),
        })
      );

      allowed.forEach((entry, i) => {
        const decimals = results[2 * i]!;
        const symbol = results[2 * i + 1]!;
        expect(decimals.status, `${entry.address} decimals()`).toBe("success");
        if (entry.symbol) expect(symbol.result, `${entry.address} symbol()`).toBe(entry.symbol);
        if (entry.address === config.wrappedNative.address.toLowerCase()) {
          expect(decimals.result).toBe(config.wrappedNative.decimals);
        }
      });
    }, 60_000);
  }
});
