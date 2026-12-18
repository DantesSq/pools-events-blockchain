import { describe, expect, it } from "bun:test";
import type { Address } from "viem";
import type { LogRangeRequest } from "../../logs/get-logs";
import type { BlockHeader, LogPage, LogSource } from "../../logs/types";
import type { CreationLog } from "../creation-logs/shared";
import type { HeadDiscoveryResult } from "../head";
import type { DiscoveryDeployment } from "../targets";
import { TipPools } from "../tip-pools";
import { address, hash, initializeLog, pairLog, poolCreatedLog, quiet, v2, v3, v4 } from "./creation-fixtures";

const pin = v4.deployBlock + 100n;

/** Answers from a set of logs the test may change, filtered by the requested addresses and blocks. */
class WorldLogSource implements LogSource {
  readonly chain = "ETH" as const;
  readonly requests: LogRangeRequest[] = [];
  logs: CreationLog[];

  constructor(logs: CreationLog[]) {
    this.logs = logs;
  }

  async page(request: LogRangeRequest): Promise<LogPage> {
    this.requests.push(request);
    const addresses = new Set((request.address as Address[]).map((entry) => entry.toLowerCase()));
    return { from: request.fromBlock, to: request.toBlock, logs: this.logs.filter((entry) =>
      addresses.has(entry.address.toLowerCase()) && entry.blockNumber >= request.fromBlock && entry.blockNumber <= request.toBlock) };
  }
}

/** The head tracker's journal: its last three blocks, up to `head`, each hashed `block:<n>` unless forked. */
function journal(head: bigint, forked: bigint[] = []): BlockHeader[] {
  const blockHash = (number: bigint) => hash(forked.includes(number) ? `fork:${number}` : `block:${number}`);
  return [head - 2n, head - 1n, head].map((number) => ({ number, hash: blockHash(number), parentHash: blockHash(number - 1n) }));
}

/** A discovery run pinned at `pinAt` that covered each listed deployment to its block. */
function discovered(pinAt: bigint, coverage: [DiscoveryDeployment, bigint][]): HeadDiscoveryResult {
  return { pin: { number: pinAt, hash: hash(`block:${pinAt}`) }, pages: 1, deployments: coverage.map(([{ target }, coveredTo]) => ({
    family: target.family, protocol: target.protocol, sourceAddress: target.sourceAddress, status: "up-to-date", coveredTo, inserted: 0, rejected: 0, flagged: 0 })) };
}

function setup(logs: CreationLog[], head = pin + 32n) {
  const world = new WorldLogSource(logs);
  const chain = { headers: journal(head) };
  const tip = new TipPools({ logs: world, config: { chain: "ETH" }, tracker: { headers: () => chain.headers }, log: quiet });
  return { world, chain, tip };
}

const created = (records: { createdBlock: bigint | null }[]) => records.map(({ createdBlock }) => createdBlock);

describe("pools created after discovery's pin", () => {
  it("holds those of the caught-up deployments, read once in one page from the block after the pin", async () => {
    const { world, tip } = setup([pairLog({ blockNumber: pin }), pairLog({ blockNumber: pin + 31n, token0: address(3), token1: address(4) }),
      initializeLog({ blockNumber: pin + 32n }), poolCreatedLog({ blockNumber: pin + 20n })]);
    const result = discovered(pin, [[v2, pin], [v4, pin], [v3, pin - 10n]]);
    expect(await tip.update(result)).toBe(2);
    expect(created(tip.pools("v2"))).toEqual([pin + 31n]);
    expect(created(tip.pools("v4"))).toEqual([pin + 32n]);
    // v3 is behind its pin: discovery would leave a gap between its registry and the tip
    expect(tip.pools("v3")).toEqual([]);
    expect(world.requests.map(({ fromBlock, toBlock }) => [fromBlock, toBlock])).toEqual([[pin + 1n, pin + 32n]]);
    expect(world.requests[0]!.address).toEqual([v2.target.sourceAddress, v4.target.sourceAddress]);
    expect(await tip.update(result)).toBe(0);
    expect(world.requests).toHaveLength(1);
  });

  it("reads only the new block once the head moves", async () => {
    const { world, chain, tip } = setup([pairLog({ blockNumber: pin + 31n }), initializeLog({ blockNumber: pin + 33n })]);
    await tip.update(discovered(pin, [[v2, pin], [v4, pin]]));
    chain.headers = journal(pin + 33n);
    expect(await tip.update(discovered(pin + 1n, [[v2, pin + 1n], [v4, pin + 1n]]))).toBe(1);
    expect(world.requests.map(({ fromBlock, toBlock }) => [fromBlock, toBlock])).toEqual([[pin + 1n, pin + 32n], [pin + 33n, pin + 33n]]);
    expect(created(tip.pools("v2"))).toEqual([pin + 31n]);
    expect(created(tip.pools("v4"))).toEqual([pin + 33n]);
  });

  it("lets go of a pool once discovery has covered its block", async () => {
    const { tip } = setup([pairLog({ blockNumber: pin + 31n })]);
    await tip.update(discovered(pin, [[v2, pin]]));
    expect(created(tip.pools("v2"))).toEqual([pin + 31n]);
    expect(await tip.update(discovered(pin + 31n, [[v2, pin + 31n]]))).toBe(0);
    expect(tip.pools("v2")).toEqual([]);
  });

  it("drops a pool whose block left the chain and reads the new fork's block", async () => {
    const { world, chain, tip } = setup([pairLog({ blockNumber: pin + 31n }), initializeLog({ blockNumber: pin + 32n })]);
    await tip.update(discovered(pin, [[v2, pin], [v4, pin]]));
    chain.headers = journal(pin + 32n, [pin + 31n, pin + 32n]);
    // offered no more as soon as the journal follows the fork, before the next read
    expect(tip.pools("v2")).toEqual([]);
    world.logs = [initializeLog({ blockNumber: pin + 31n, fee: 3000 })].map((entry) => ({ ...entry, blockHash: hash(`fork:${pin + 31n}`) }));
    expect(await tip.update(discovered(pin, [[v2, pin], [v4, pin]]))).toBe(1);
    expect(world.requests.map(({ fromBlock, toBlock }) => [fromBlock, toBlock])).toEqual([[pin + 1n, pin + 32n], [pin + 31n, pin + 32n]]);
    expect(tip.pools("v2")).toEqual([]);
    expect(tip.pools("v4").map(({ createdBlock, fee }) => [createdBlock, fee])).toEqual([[pin + 31n, 3000]]);
  });

  it("reads from discovery's coverage while it trails the pin, holding only what discovery has not covered", async () => {
    // discovery reads one block by hash where a cycle brought two, and stays a block behind its pin from then on
    const { world, chain, tip } = setup([pairLog({ blockNumber: pin }), initializeLog({ blockNumber: pin })]);
    expect(await tip.update(discovered(pin, [[v2, pin - 1n], [v4, pin]]))).toBe(1);
    expect(created(tip.pools("v2"))).toEqual([pin]);
    expect(tip.pools("v4")).toEqual([]);
    chain.headers = journal(pin + 33n);
    expect(await tip.update(discovered(pin + 1n, [[v2, pin], [v4, pin + 1n]]))).toBe(0);
    expect(world.requests.map(({ fromBlock, toBlock }) => [fromBlock, toBlock])).toEqual([[pin, pin + 32n], [pin + 33n, pin + 33n]]);
    // committed by discovery now
    expect(tip.pools("v2")).toEqual([]);
  });

  it("reads nothing while no deployment is within a few blocks of the pin", async () => {
    const { world, tip } = setup([pairLog({ blockNumber: pin + 31n })]);
    expect(await tip.update(discovered(pin, [[v2, pin - 5n], [v3, pin - 10n]]))).toBe(0);
    expect(world.requests).toEqual([]);
  });

  it("reads a deployment as far behind as the chain's own limit allows", async () => {
    const { world, chain } = setup([pairLog({ blockNumber: pin + 31n })]);
    const tip = new TipPools({ logs: world, config: { chain: "ETH", newPoolLagBlocks: 40 }, tracker: { headers: () => chain.headers }, log: quiet });
    expect(await tip.update(discovered(pin, [[v2, pin - 40n], [v3, pin - 41n]]))).toBe(1);
    expect(world.requests.map(({ fromBlock, toBlock, address: asked }) => [fromBlock, toBlock, asked])).toEqual([[pin - 39n, pin + 32n, [v2.target.sourceAddress]]]);
  });

  it("reads the tip again for a deployment that catches up", async () => {
    const { world, tip } = setup([pairLog({ blockNumber: pin + 31n }), initializeLog({ blockNumber: pin + 20n })]);
    await tip.update(discovered(pin, [[v2, pin], [v4, pin - 5n]]));
    expect(await tip.update(discovered(pin, [[v2, pin], [v4, pin]]))).toBe(1);
    expect(world.requests.map(({ fromBlock }) => fromBlock)).toEqual([pin + 1n, pin + 1n]);
    expect(created(tip.pools("v2"))).toEqual([pin + 31n]);
    expect(created(tip.pools("v4"))).toEqual([pin + 20n]);
  });

  it("withholds a deployment whose page holds a log it rejects, and holds the others'", async () => {
    const { tip } = setup([pairLog({ blockNumber: pin + 31n, pair: address(99) }), initializeLog({ blockNumber: pin + 32n })]);
    expect(await tip.update(discovered(pin, [[v2, pin], [v4, pin]]))).toBe(1);
    expect(tip.pools("v2")).toEqual([]);
    expect(created(tip.pools("v4"))).toEqual([pin + 32n]);
  });
});
