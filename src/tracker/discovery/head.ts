import { toEventSelector, type AbiEvent } from "viem";
import type { ChainConfig } from "@/chains/types";
import type { TrackerDb } from "../db/open";
import { getCoverage, recordCoverage } from "../db/repositories/coverage";
import { countPools, flagDiscoveryDiscrepancies, upsertPools } from "../db/repositories/pools";
import { checkPin } from "../logs/canonical";
import type { HeadTracker } from "../logs/head-tracker";
import type { BlockInterval } from "../logs/intervals";
import type { LogPage, LogSource } from "../logs/types";
import type { RpcPool } from "../providers/pool";
import { decodeCreationPage } from "./creation-logs/page";
import { normalizeAddress, type CreationLog, type DecodedCreation } from "./creation-logs/shared";
import { readFactoryCounts } from "./factory-counts";
import { confirmedPin } from "./pin";
import { discoveryLogStreamId, discoveryStreamId } from "./run/streams";
import { validateLogPage } from "./run/validate-page";
import { discoveryDeployments, type DiscoveryDeployment } from "./targets";
import type { BlockRef } from "./types";

/** By hash costs one request per block, a range page two (logs + head guard): hashes win up to two blocks. */
export const DISCOVERY_BLOCKS_BY_HASH = 2;
/**
 * A v2 factory's pool count (`factoryCountCall`) is read once this many blocks have passed since it last matched the
 * registry: in between, a missed pair still shows at the next `PairCreated`, whose count skips it.
 * A chain with faster blocks sets `pairCountEveryBlocks`.
 */
const PAIR_COUNT_EVERY_BLOCKS = 128;

export type HeadDiscoveryOptions = {
  db: TrackerDb;
  pool: RpcPool;
  logs: LogSource;
  config: Pick<ChainConfig, "chain" | "discoveryConfirmations" | "discoveryMaxLagBlocks" | "pairCountEveryBlocks" | "multicall3">;
  tracker?: Pick<HeadTracker, "headers">;
  log?: Pick<Console, "warn">;
};

export type HeadDiscoveryOutcome = {
  family: DiscoveryDeployment["target"]["family"];
  protocol: string;
  sourceAddress: DiscoveryDeployment["target"]["sourceAddress"];
  /** `waiting`: too far behind for the runner; `incomplete`: this page was withheld and is read again next cycle */
  status: "committed" | "up-to-date" | "waiting" | "incomplete";
  coveredTo: bigint;
  range?: BlockInterval;
  inserted: number;
  rejected: number;
  flagged: number;
};

export type HeadDiscoveryResult = { pin: BlockRef; pages: number; deployments: HeadDiscoveryOutcome[] };

type Group = { streamId: string; members: DiscoveryDeployment[]; ends: Map<DiscoveryDeployment, bigint>; from: bigint; to: bigint };

/**
 * Every registered deployment of a chain, one pass per `run()`: one page for those at the newest
 * common coverage end, one for those catching up behind it, read side by side. A deployment's
 * failure withholds only its own part of the page. An endpoint error fails the pass before its group
 * commits anything; the other group's commits stand.
 */
export class HeadDiscovery {
  private readonly db: TrackerDb;
  private readonly pool: RpcPool;
  private readonly logs: LogSource;
  private readonly config: HeadDiscoveryOptions["config"];
  private readonly tracker: Pick<HeadTracker, "headers"> | undefined;
  private readonly log: Pick<Console, "warn">;
  private readonly maxLag: bigint;
  private readonly countEvery: bigint;
  /** per v2 factory, the block its count last matched the registry at; none until it has, so a start reads it */
  private readonly countMatched = new Map<string, bigint>();

  constructor(options: HeadDiscoveryOptions) {
    const { db, pool, logs, config, tracker, log = console } = options;
    if (logs.chain !== config.chain) throw new Error("Log source belongs to another chain");
    const { discoveryMaxLagBlocks: maxLag } = config;
    if (maxLag === undefined || !Number.isSafeInteger(maxLag) || maxLag < 1) {
      throw new Error(`${config.chain} sets no valid discoveryMaxLagBlocks`);
    }
    this.db = db;
    this.pool = pool;
    this.logs = logs;
    this.config = config;
    this.tracker = tracker;
    this.log = log;
    this.maxLag = BigInt(maxLag);
    this.countEvery = BigInt(config.pairCountEveryBlocks ?? PAIR_COUNT_EVERY_BLOCKS);
  }

  async run(): Promise<HeadDiscoveryResult> {
    const deployments = discoveryDeployments(this.config.chain);
    const pin = await confirmedPin(this.pool, this.config.discoveryConfirmations, 0n, this.tracker);

    const outcomes = new Map<DiscoveryDeployment, HeadDiscoveryOutcome>();
    const ends = new Map<DiscoveryDeployment, bigint>();
    
    for (const deployment of deployments) {
      const end = coverageEnd(this.db, deployment);
      if (end >= pin.number) outcomes.set(deployment, outcome(deployment, "up-to-date", end));
      else if (pin.number - end > this.maxLag) outcomes.set(deployment, outcome(deployment, "waiting", end));
      else ends.set(deployment, end);
    }

    const groups: Group[] = [];
    if (ends.size > 0) {
      const frontier = [...ends.values()].reduce((max, end) => end > max ? end : max);
      const tip = [...ends.keys()].filter((deployment) => ends.get(deployment) === frontier);
      const behind = [...ends.keys()].filter((deployment) => ends.get(deployment)! < frontier);
      groups.push({ streamId: "discovery:head", members: tip, ends, from: frontier + 1n, to: pin.number });
      if (behind.length > 0) {
        const oldest = behind.map((deployment) => ends.get(deployment)!).reduce((min, end) => end < min ? end : min);
        groups.push({ streamId: "discovery:catch-up", members: behind, ends, from: oldest + 1n, to: frontier });
      }
    }

    const read = await Promise.all(groups.map((group) => this.readGroup(group, pin)));
    for (const results of read) for (const [deployment, result] of results) outcomes.set(deployment, result);
    return { pin, pages: groups.length, deployments: deployments.map((deployment) => outcomes.get(deployment)!) };
  }

  private async readGroup(group: Group, pin: BlockRef): Promise<Map<DiscoveryDeployment, HeadDiscoveryOutcome>> {
    const events = new Map<string, AbiEvent>();
    for (const { creationEvent } of group.members) events.set(toEventSelector(creationEvent.event), creationEvent.event);
    const page = await this.logs.page({ streamId: group.streamId, shape: "address",
      address: group.members.map(({ target }) => target.sourceAddress),
      events: [...events.values()], strict: false, fromBlock: group.from, toBlock: group.to });
    if (page.from !== group.from || page.to < page.from || page.to > group.to) {
      throw new Error("Head discovery page does not cover the requested prefix");
    }

    const v2 = group.members.filter(({ target, deployBlock }) => target.family === "v2" && deployBlock <= page.to &&
      pairCountOwed(this.countMatched.get(target.sourceAddress), page.to, this.countEvery));
    const read = await readFactoryCounts(this.pool, this.config, v2.map(({ target }) => target), page.to);
    const counts = new Map(v2.map((deployment, index) => [deployment, read[index]!]));
    await checkPin(this.pool, pin, this.tracker?.headers(), "Discovery pin");

    const routed = new Map<string, CreationLog[]>(group.members.map(({ target }) => [target.sourceAddress, []]));
    for (const entry of page.logs) {
      const bucket = routed.get(normalizeAddress(entry.address));
      if (!bucket) throw new Error(`Head discovery page holds a log from unrequested ${entry.address}`);
      bucket.push(entry);
    }
    return new Map(group.members.map((deployment) => [deployment, this.commitDeployment(deployment, {
      from: page.from, to: page.to, logs: routed.get(deployment.target.sourceAddress)!,
    }, group.ends.get(deployment)!, counts.get(deployment))]));
  }

  private commitDeployment(
    deployment: DiscoveryDeployment,
    page: Pick<LogPage, "from" | "to" | "logs">,
    end: bigint,
    pairCount: bigint | undefined,
  ): HeadDiscoveryOutcome {
    const { db, log } = this;
    const { target, deployBlock } = deployment;
    const range = { from: page.from > deployBlock ? page.from : deployBlock, to: page.to };
    // the page ends before this deployment existed: nothing to read yet
    if (range.to < range.from) return outcome(deployment, "up-to-date", end);
    const streamId = discoveryStreamId(target);
    try {
      const { decoded, rejected } = decodeCreationPage(deployment, { ...range, logs: page.logs }, log, streamId);
      if (rejected > 0) {
        log.warn(`[discovery] ${streamId}: page ${range.from}..${range.to} withheld after ${rejected} rejected logs`);
        return { ...outcome(deployment, "incomplete", end), range, rejected };
      }
      const records = decoded.map(({ record }) => record);
      validateLogPage({ records, rejected: 0, cursor: range.to.toString(), range }, target, range);
      const committed = db.transaction(() => {
        const flagged = target.family !== "v2" ? flagDiscoveryDiscrepancies(db, target, range, records) : [];
        const inserted = upsertPools(db, records);
        if (target.family === "v2") checkPairCounts(db, deployment, range.to, decoded, pairCount);
        recordCoverage(db, streamId, range);
        recordCoverage(db, discoveryLogStreamId(target), range);
        return { inserted, flagged };
      })();
      if (pairCount !== undefined) this.countMatched.set(target.sourceAddress, range.to);
      for (const id of committed.flagged) log.warn(`[discovery] ${streamId}: registry discrepancy ${id}; retained and flagged`);
      return { ...outcome(deployment, "committed", range.to > end ? range.to : end), range,
        inserted: committed.inserted, flagged: committed.flagged.length };
    } catch (error) {
      // the count is read again next cycle, until it matches
      this.countMatched.delete(target.sourceAddress);
      log.warn(`[discovery] ${streamId}: page ${range.from}..${range.to} withheld: ${error instanceof Error ? error.message : String(error)}`);
      return { ...outcome(deployment, "incomplete", end), range };
    }
  }
}

/** The end of the coverage that starts at the deploy block; one block before it when there is none. */
export function coverageEnd(db: TrackerDb, deployment: DiscoveryDeployment): bigint {
  const prefix = getCoverage(db, discoveryStreamId(deployment.target)).find((range) => range.from <= deployment.deployBlock);
  return prefix ? prefix.to : deployment.deployBlock - 1n;
}

function outcome(deployment: DiscoveryDeployment, status: HeadDiscoveryOutcome["status"], coveredTo: bigint): HeadDiscoveryOutcome {
  const { family, protocol, sourceAddress } = deployment.target;
  return { family, protocol, sourceAddress, status, coveredTo, inserted: 0, rejected: 0, flagged: 0 };
}

function pairCountOwed(matched: bigint | undefined, blockNumber: bigint, every: bigint): boolean {
  return matched === undefined || blockNumber - matched >= every;
}

/**
 * The page's `PairCreated` counts run without a gap up to the registry's count, and that count is the
 * factory's own when it was read.
 */
function checkPairCounts(db: TrackerDb, deployment: DiscoveryDeployment, blockNumber: bigint, decoded: readonly DecodedCreation[], onChain: bigint | undefined): void {
  if (onChain === undefined && decoded.length === 0) return;
  const registry = BigInt(countPools(db, deployment.target, blockNumber));
  const last = onChain ?? registry;
  const first = last - BigInt(decoded.length) + 1n;
  if (registry !== last || decoded.some((entry, index) => entry.pairCount !== first + BigInt(index))) {
    throw new Error(`Factory count ${onChain ?? "(not read)"} at ${blockNumber} differs from the registry (${registry}) or the PairCreated sequence`);
  }
}
