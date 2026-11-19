import { describe, expect, it } from "bun:test";
import { toHex } from "viem";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { HeadTracker } from "../../logs/head-tracker";
import { StatePoller } from "../../state/poll";
import { branch, chainHarness, pair } from "../../state/__tests__/fixtures/chain";
import { readV2Reserves } from "../snapshot";
import { createV2Stream } from "../state";

const pairB = toHex(2, { size: 20 });
const pairC = toHex(3, { size: 20 });
const request = { streamId: "state:v2", shape: "dense-topic" as const, event: UNIV2_SYNC_EVENT };

describe("v2 reserve snapshot", () => {
  it("reads every pair's reserves pinned to the block, in pages, and reports failed calls", async () => {
    const chain = branch(12);
    const t = chainHarness(chain, { maxMulticallCalls: 2 });
    t.reserves.set(pair, [10n, 20n, 1n]);
    t.reserves.set(pairC, [30n, 40n, 1n]);
    const snapshot = await readV2Reserves(t.pool, t.config, [pair, pairB, pairC], chain[12]!);
    expect(snapshot.states).toEqual(new Map([
      [pair, { reserve0: 10n, reserve1: 20n, blockNumber: 12n }],
      [pairC, { reserve0: 30n, reserve1: 40n, blockNumber: 12n }],
    ]));
    expect(snapshot.failed).toEqual([pairB]);
    expect(t.multicallCalls.map(({ blockNumber, contracts }) => [blockNumber, contracts])).toEqual([[12n, 2], [12n, 1]]);
  });

  it("admits pairs into a running stream at its cursor", async () => {
    const chain = branch(12);
    const t = chainHarness(chain);
    t.reserves.set(pairB, [7n, 8n, 1n]);
    const tracker = new HeadTracker({ pool: t.pool, config: t.config });
    const stream = createV2Stream({ chain: "ETH", reorgDepth: t.config.reorgDepth,
      initial: { cursor: chain[9]!, states: new Map([[pair, { reserve0: 1n, reserve1: 2n, blockNumber: 9n }]]) } });
    const poller = new StatePoller({ pool: t.pool, tracker, config: t.config, stream, request });
    t.onLogs(() => []); // the fixture's placeholder logs are not Syncs
    await poller.poll(); await poller.poll();
    const failed: string[] = [];
    const result = await poller.admit(async (at) => {
      const snapshot = await readV2Reserves(t.pool, t.config, [pairB, pairC], at);
      failed.push(...snapshot.failed);
      return snapshot.states;
    });
    expect(result).toMatchObject({ admitted: 1, cursor: { number: 12n } });
    expect(failed).toEqual([pairC]);
    expect(t.multicallCalls.at(-1)!.blockNumber).toBe(12n);
    expect(stream.getState(pairB)).toEqual({ reserve0: 7n, reserve1: 8n, blockNumber: 12n });
    expect(stream.getStatus(pairB)).toBe("synced");
  });
});
