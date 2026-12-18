import { toEventSelector, type AbiEvent, type Hash } from "viem";
import type { ChainConfig } from "@/chains/types";
import type { HeadTracker } from "../logs/head-tracker";
import type { BlockHeader, LogPage, LogSource } from "../logs/types";
import { decodeCreationPage } from "./creation-logs/page";
import { normalizeAddress, type CreationLog } from "./creation-logs/shared";
import type { HeadDiscoveryResult } from "./head";
import { validateLogPage } from "./run/validate-page";
import { discoveryDeployments, type DiscoveryDeployment } from "./targets";
import type { RegistryRecord } from "./types";

const TIP_STREAM_ID = "discovery:tip";
/**
 * Discovery's coverage trails its pin by a block from any cycle with two new blocks on (its
 * by-hash page holds only the first), more after a shortened page; a deployment further behind is
 * catching up through discovery's own pages. A chain with faster blocks sets `newPoolLagBlocks`.
 */
const TIP_LAG_BLOCKS = 4;

type HeldPool = { record: RegistryRecord; blockHash: Hash };
type CoverageEnds = ReadonlyMap<string, bigint>;

/**
 * Pools created after head discovery's coverage, read at the head and held in memory only, until
 * discovery commits them to the registry about `discoveryConfirmations` blocks later (D53):
 * selection offers them meanwhile, so a new pool is tracked about one cycle after its creation.
 * Only deployments covered to within `TIP_LAG_BLOCKS` of the pin are read, from the block after
 * the lowest of their coverage ends, so the registry and the tip meet without a gap.
 */
export class TipPools {
  private readonly maxLag: bigint;
  private readonly logs: LogSource;
  private readonly tracker: Pick<HeadTracker, "headers">;
  private readonly deployments: readonly DiscoveryDeployment[];
  private readonly log: Pick<Console, "warn">;
  private held: HeldPool[] = [];
  /** blocks after discovery's coverage already read, with the hash the journal gave them; none for a block older than the journal */
  private readonly read = new Map<bigint, Hash | undefined>();
  /** the sources the read blocks were read for: another set reads the tip again */
  private readFor = "";

  constructor(options: {
    logs: LogSource;
    config: Pick<ChainConfig, "chain" | "newPoolLagBlocks">;
    tracker: Pick<HeadTracker, "headers">;
    log?: Pick<Console, "warn">;
  }) {
    const { logs, config, tracker, log = console } = options;
    if (logs.chain !== config.chain) throw new Error("Log source belongs to another chain");
    this.maxLag = BigInt(config.newPoolLagBlocks ?? TIP_LAG_BLOCKS);
    this.logs = logs;
    this.tracker = tracker;
    this.deployments = discoveryDeployments(config.chain);
    this.log = log;
  }

  /** The held pools of one family whose creation block is still on the chain the head tracker follows. */
  pools(family: RegistryRecord["family"]): RegistryRecord[] {
    const journal = this.tracker.headers();
    return this.held.filter(({ record, blockHash }) => record.family === family && onChain(journal, record.createdBlock!, blockHash))
      .map(({ record }) => record);
  }

  /**
   * After a discovery run: lets go of the pools it has committed and of those whose block left the
   * chain, then reads the blocks after its coverage not read yet, up to the head. Returns how many
   * pools it newly holds.
   */
  async update(discovered: HeadDiscoveryResult): Promise<number> {
    const journal = this.tracker.headers();
    const ends: CoverageEnds = new Map(discovered.deployments.map(({ family, sourceAddress, coveredTo }) => [`${family}:${sourceAddress}`, coveredTo]));
    this.held = this.held.filter(({ record, blockHash }) =>
      record.createdBlock! > coverageEnd(ends, record) && onChain(journal, record.createdBlock!, blockHash));

    const caughtUp = this.deployments.filter(({ target }) => coverageEnd(ends, target) >= discovered.pin.number - this.maxLag);
    const readFor = caughtUp.map(({ target }) => target.sourceAddress).sort().join(",");
    if (readFor !== this.readFor) {
      this.read.clear();
      this.readFor = readFor;
    }
    const head = journal.at(-1);
    if (!head || caughtUp.length === 0) return 0;

    const start = caughtUp.map(({ target }) => coverageEnd(ends, target)).reduce((min, end) => end < min ? end : min) + 1n;
    for (const [number, blockHash] of this.read) {
      if (number < start || (blockHash !== undefined && !onChain(journal, number, blockHash))) this.read.delete(number);
    }
    const hashes = new Map(journal.map((header) => [header.number, header.hash]));
    const events = new Map<string, AbiEvent>();
    for (const { creationEvent } of caughtUp) events.set(toEventSelector(creationEvent.event), creationEvent.event);
    let from = start;
    while (this.read.has(from)) from++;
    let added = 0;
    while (from <= head.number) {
      const page = await this.logs.page({ streamId: TIP_STREAM_ID, shape: "address", address: caughtUp.map(({ target }) => target.sourceAddress),
        events: [...events.values()], strict: false, fromBlock: from, toBlock: head.number });
      if (page.from !== from || page.to < page.from || page.to > head.number) throw new Error("Tip discovery page does not cover the requested blocks");
      added += this.hold(caughtUp, ends, page);
      for (let number = page.from; number <= page.to; number++) this.read.set(number, hashes.get(number));
      from = page.to + 1n;
    }
    return added;
  }

  private hold(deployments: readonly DiscoveryDeployment[], ends: CoverageEnds, page: LogPage): number {
    const routed = new Map<string, CreationLog[]>(deployments.map(({ target }) => [target.sourceAddress, []]));
    for (const entry of page.logs) {
      const bucket = routed.get(normalizeAddress(entry.address));
      if (!bucket) throw new Error(`Tip discovery page holds a log from unrequested ${entry.address}`);
      bucket.push(entry);
    }
    const blockHashes = new Map(page.logs.map((entry) => [entry.blockNumber, entry.blockHash]));
    const range = { from: page.from, to: page.to };
    let added = 0;
    for (const deployment of deployments) {
      const { decoded, rejected } = decodeCreationPage(deployment, { ...range, logs: routed.get(deployment.target.sourceAddress)! }, this.log, TIP_STREAM_ID);
      // discovery reads the same blocks again at its pin and withholds them there
      if (rejected > 0) continue;
      const records = decoded.map(({ record }) => record);
      validateLogPage({ records, rejected: 0, cursor: range.to.toString(), range }, deployment.target, range);
      const end = coverageEnd(ends, deployment.target);
      for (const record of records) {
        // the read starts after the deployment furthest behind: the others' pools up to their own ends are in the registry already
        if (record.createdBlock! <= end) continue;
        if (this.held.some((held) => held.record.sourceAddress === record.sourceAddress && held.record.poolId === record.poolId)) continue;
        this.held.push({ record, blockHash: blockHashes.get(record.createdBlock!)! });
        added++;
      }
    }
    return added;
  }
}

/** The last block discovery has covered for a deployment; -1 for one the run did not report. */
function coverageEnd(ends: CoverageEnds, target: Pick<RegistryRecord, "family" | "sourceAddress">): bigint {
  return ends.get(`${target.family}:${target.sourceAddress}`) ?? -1n;
}

/** A block older than the journal is past any reorg the head tracker follows. */
function onChain(journal: readonly BlockHeader[], number: bigint, blockHash: Hash): boolean {
  const header = journal.find((entry) => entry.number === number);
  if (header) return header.hash === blockHash;
  return journal.every((entry) => entry.number > number);
}
