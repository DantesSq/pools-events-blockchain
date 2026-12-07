import { describe, expect, it } from "bun:test";
import { ETHEREUM } from "@/chains/ethereum";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import { openTrackerDb } from "../../db/open";
import { listPoolIds } from "../../db/repositories/pools";
import { createEndpointClient } from "../../providers/endpoint-client";
import { RpcError } from "../../providers/errors";
import { createRpcPool } from "../../providers/pool";
import { readV2Reserves } from "../snapshot";

/**
 * The snapshot read against real pairs: the same block asked of two endpoints yields the same
 * reserves, every registry pair answers, and pinning works at a block below head.
 * Gate: TRACKER_LIVE=1; reads the ETH registry read-only; ~6 requests.
 */
const maybe = process.env.TRACKER_LIVE === "1" ? describe : describe.skip;

maybe("v2 reserve snapshot — live", () => {
  it("answers identically from two endpoints for real Uniswap v2 pairs at one pinned block", async () => {
    const requestLimit = 20;
    let sent = 0;
    const pool = createRpcPool({
      config: ETHEREUM,
      createClient: (url, instrument, measured) => createEndpointClient(url, {
        supportsBatch: measured.supportsBatch === true,
        instrument: (method, send) => instrument(method, () => {
          if (sent >= requestLimit) throw new RpcError("Snapshot budget exhausted", { method, knownKind: "execution" });
          sent += 1;
          return send();
        }),
      }),
    });
    const db = openTrackerDb("data/ETH.db", { readonly: true });
    const factory = resolveV2Venue("uniswap", "ETH").deployment.factory.toLowerCase() as `0x${string}`;
    const pairs = listPoolIds(db, { chain: "ETH", family: "v2", sourceAddress: factory }, 10_000_835n, 10_500_000n).slice(0, 40);
    db.close();
    expect(pairs.length).toBe(40);

    const head = await pool.use({ role: "head" }, (client) => client.getBlock({ blockTag: "latest" }));
    const at = { number: head.number - 10n, hash: head.hash };
    const reads = [];
    for (const exclude of [[], [ETHEREUM.rpcs.find(({ roles }) => roles.includes("state"))!.url]]) {
      reads.push(await readV2Reserves({ ...pool, use: (selector, work) => pool.use({ ...selector, exclude }, work) }, ETHEREUM, pairs as `0x${string}`[], at));
    }

    expect(reads[0]!.failed).toEqual([]);
    expect(reads[0]!.states.size).toBe(40);
    expect([...reads[0]!.states.values()].every((state) => state.blockNumber === at.number)).toBe(true);
    expect(reads[1]!.states).toEqual(reads[0]!.states);
    expect(sent).toBeLessThanOrEqual(requestLimit);
  });
});
