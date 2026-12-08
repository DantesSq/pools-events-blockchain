import { describe, expect, it } from "bun:test";
import { parseAbiItem, toEventSelector, type AbiEvent, type Address, type Hash, type Log } from "viem";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { INITIALIZE_EVENT, POOL_STATE_EVENTS } from "@/pools/v4/core/events";
import { address, hash, v2, v3, v4 } from "../../discovery/__tests__/creation-fixtures";
import { discoveryDeployments } from "../../discovery/targets";
import { RpcError } from "../../providers/errors";
import type { RpcPool } from "../../providers/pool";
import { v3StateEvents } from "../../v3/state/decode-log";
import { BlockLogs } from "../block-logs";
import type { LogFilter } from "../get-logs";
import type { BlockHeader } from "../types";

type Query = { blockHash: Hash; event?: AbiEvent; events?: readonly AbiEvent[]; address?: Address | Address[]; args?: unknown };
type MinedLog = Log<bigint, number, false>;

const header = (number: bigint): BlockHeader => ({ number, hash: hash(`block:${number}`), parentHash: hash(`block:${number - 1n}`) });
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

/** A node: answers a query by block hash, its events' selectors and its addresses, as `eth_getLogs` does. */
class World {
  readonly reads: Query[] = [];
  readonly logs: MinedLog[] = [];
  failNext = false;
  readonly pool = { use: async (_selector, work) => work({ getLogs: (query: Query) => this.getLogs(query) } as never, {} as never), stats: () => [] } satisfies RpcPool;

  add(block: BlockHeader, entries: [Address, AbiEvent][]): void {
    for (const [emitter, event] of entries) {
      const index = this.logs.filter(({ blockHash }) => blockHash === block.hash).length;
      this.logs.push({ address: emitter, topics: [toEventSelector(event)], data: "0x", blockNumber: block.number, blockHash: block.hash,
        transactionHash: hash(`tx:${block.hash}:${index}`), transactionIndex: index, logIndex: index, removed: false });
    }
  }

  answer(query: Query): MinedLog[] {
    const selectors = new Set((query.events ?? (query.event ? [query.event] : [])).map((event) => toEventSelector(event)));
    const addresses = query.address === undefined ? undefined : new Set([query.address].flat().map((entry) => entry.toLowerCase()));
    return this.logs.filter((entry) => entry.blockHash === query.blockHash && (selectors.size === 0 || selectors.has(entry.topics[0]!)) &&
      (!addresses || addresses.has(entry.address.toLowerCase())));
  }

  private async getLogs(query: Query): Promise<MinedLog[]> {
    this.reads.push(query);
    if (this.failNext) {
      this.failNext = false;
      throw new RpcError("endpoint failed", { method: "eth_getLogs", knownKind: "timeout" });
    }
    return this.answer(query);
  }
}

const poolManager = v4.target.sourceAddress;
const creationEvents = [...new Map(discoveryDeployments("ETH").map(({ creationEvent }) => [toEventSelector(creationEvent.event), creationEvent.event])).values()];
const readers: Record<string, LogFilter> = {
  v2: { event: UNIV2_SYNC_EVENT },
  v3: { events: v3StateEvents("ETH").events },
  v4: { address: poolManager, events: POOL_STATE_EVENTS },
  discovery: { address: discoveryDeployments("ETH").map(({ target }) => target.sourceAddress), events: creationEvents },
};

/** Every reader's kind of log, some from addresses a reader with an address filter does not ask for, and one nobody asks for. */
function mixedBlock(world: World, block: BlockHeader): void {
  const swap = POOL_STATE_EVENTS.find(({ name }) => name === "Swap")!;
  world.add(block, [
    [address(10), UNIV2_SYNC_EVENT], [address(11), v3StateEvents("ETH").events[0]!], [poolManager, swap], [address(12), swap],
    [v2.target.sourceAddress, v2.creationEvent.event], [address(13), v2.creationEvent.event], [v3.target.sourceAddress, v3.creationEvent.event],
    [poolManager, INITIALIZE_EVENT], [address(14), TRANSFER], [address(10), UNIV2_SYNC_EVENT],
  ]);
}

function setup(journal: BlockHeader[]) {
  const world = new World();
  const chain = { journal };
  const blockLogs = new BlockLogs({ pool: world.pool, tracker: { headers: () => chain.journal } });
  return { world, chain, blockLogs };
}

describe("one read per block for every reader", () => {
  it("answers each reader as its own request would, reading a block once all their events are known", async () => {
    const [first, second] = [header(100n), header(101n)];
    const t = setup([first, second]);
    mixedBlock(t.world, first);
    mixedBlock(t.world, second);
    for (const block of [first, second]) {
      for (const filter of Object.values(readers)) {
        const page = await t.blockLogs.at(block, filter);
        expect(page).toMatchObject({ from: block.number, to: block.number });
        expect(page.logs).toEqual(t.world.answer({ ...filter, blockHash: block.hash } as Query));
      }
    }
    // the first block is read again for each reader whose events were new; the second once, by topic alone
    const reads = (block: BlockHeader) => t.world.reads.filter(({ blockHash }) => blockHash === block.hash);
    expect(reads(first)).toHaveLength(4);
    expect(reads(second)).toHaveLength(1);
    expect(reads(second)[0]!.address).toBeUndefined();
    expect(reads(second)[0]!.events).toHaveLength(1 + v3StateEvents("ETH").events.length + POOL_STATE_EVENTS.length + creationEvents.length);
  });

  it("serves a block from its copy while the journal holds it, and reads it again once it has left", async () => {
    const t = setup([header(100n), header(101n), header(102n)]);
    mixedBlock(t.world, header(100n));
    const early = await t.blockLogs.at(header(100n), readers.v2!);
    expect(await t.blockLogs.at(header(100n), readers.v2!)).toEqual(early);
    expect(t.world.reads).toHaveLength(1);
    t.chain.journal = [header(101n), header(102n), header(103n)];
    await t.blockLogs.at(header(103n), readers.v2!);
    expect(await t.blockLogs.at(header(100n), readers.v2!)).toEqual(early);
    expect(t.world.reads.map(({ blockHash }) => blockHash)).toEqual([header(100n).hash, header(103n).hash, header(100n).hash]);
  });

  it("keeps a block from another fork apart", async () => {
    const block = header(100n);
    const fork = { ...block, hash: hash("fork:100") };
    const t = setup([block]);
    mixedBlock(t.world, block);
    await t.blockLogs.at(block, readers.v2!);
    t.chain.journal = [fork];
    expect((await t.blockLogs.at(fork, readers.v2!)).logs).toEqual([]);
    expect(t.world.reads).toHaveLength(2);
  });

  it("keeps no failed read: the next request reads the block again", async () => {
    const block = header(100n);
    const t = setup([block]);
    mixedBlock(t.world, block);
    t.world.failNext = true;
    await expect(t.blockLogs.at(block, readers.v2!)).rejects.toThrow("endpoint failed");
    expect((await t.blockLogs.at(block, readers.v2!)).logs).toHaveLength(2);
    expect(t.world.reads).toHaveLength(2);
  });

  it("lets a request it cannot answer from a copy read for itself", async () => {
    const block = header(100n);
    const t = setup([block]);
    mixedBlock(t.world, block);
    const byArgument = { event: v2.creationEvent.event, args: { token0: address(1) } } as LogFilter;
    await t.blockLogs.at(block, byArgument);
    await t.blockLogs.at(block, { address: poolManager } as LogFilter);
    expect(t.world.reads.map(({ args, address: emitter, events }) => [args, emitter, events])).toEqual([
      [{ token0: address(1) }, undefined, undefined], [undefined, poolManager, undefined]]);
    // neither taught the copy an event
    await t.blockLogs.at(block, readers.v2!);
    expect(t.world.reads.at(-1)!.events).toEqual([UNIV2_SYNC_EVENT]);
  });
});
