import type { Hash } from "viem";
import { UNIV2_FACTORY_ABI } from "@/pools/v2/protocols/univ2-abi";
import { checkPin } from "../logs/canonical";
import type { HeadTracker } from "../logs/head-tracker";
import type { BlockInterval } from "../logs/intervals";
import type { LogSource } from "../logs/types";
import type { RpcPool } from "../providers/pool";
import { decodeCreationPage } from "./creation-logs/page";
import { confirmedPin } from "./pin";
import { discoveryStreamId } from "./run";
import type { DiscoveryDeployment } from "./targets";
import type { BlockOrderedSource, BlockRef, DiscoveryPage } from "./types";

export class LogDiscoverySource implements BlockOrderedSource {
  readonly id = "logs";
  private readonly pool: RpcPool;
  private readonly logs: LogSource;
  private readonly deployment: DiscoveryDeployment;
  private readonly confirmations: number;
  private readonly log: Pick<Console, "warn">;
  private readonly streamId: string;
  private readonly tracker: Pick<HeadTracker, "headers"> | undefined;
  // v2 pages compare factory counts at their edges; the next page starts where this one ended.
  private lastCount: { pin: Hash; block: bigint; count: bigint } | undefined;

  constructor(options: {
    pool: RpcPool;
    logs: LogSource;
    deployment: DiscoveryDeployment;
    confirmations: number;
    log?: Pick<Console, "warn">;
    /** The runner's head tracker: pin and pin checks from its journal, the network only for heights it no longer holds. */
    tracker?: Pick<HeadTracker, "headers">;
  }) {
    const { pool, logs, deployment, confirmations, log = console, tracker } = options;
    if (logs.chain !== deployment.target.chain) throw new Error("Log source belongs to another chain");
    if (!Number.isSafeInteger(confirmations) || confirmations < 0) throw new Error("Invalid discovery confirmations");
    this.pool = pool;
    this.logs = logs;
    this.deployment = deployment;
    this.confirmations = confirmations;
    this.log = log;
    this.streamId = discoveryStreamId(deployment.target);
    this.tracker = tracker;
  }

  pin(): Promise<BlockRef> {
    return confirmedPin(this.pool, this.confirmations, this.deployment.deployBlock, this.tracker);
  }

  checkPin(pin: BlockRef): Promise<void> {
    return checkPin(this.pool, pin, this.tracker?.headers(), "Discovery pin");
  }

  async page({ from, to, pin }: { from: bigint; to: bigint; pin: BlockRef }): Promise<DiscoveryPage & { range: BlockInterval }> {
    const { target, creationEvent, deployBlock } = this.deployment;
    if (from < deployBlock || from > to || to > pin.number) throw new Error("Invalid discovery interval");
    const carried = this.lastCount?.pin === pin.hash && this.lastCount.block === from - 1n ? this.lastCount.count : undefined;
    const previous = target.family !== "v2" ? 0n : carried ?? await this.pairCountAt(from - 1n);
    const page = await this.logs.page({ streamId: this.streamId, shape: "address", address: target.sourceAddress,
      event: creationEvent.event, strict: false, fromBlock: from, toBlock: to });

    const { decoded, rejected } = decodeCreationPage(this.deployment, page, this.log, this.streamId);
    if (rejected === 0 && target.family === "v2") {
      const count = await this.pairCountAt(page.to);
      if (count - previous !== BigInt(decoded.length) ||
        decoded.some((entry, index) => entry.pairCount !== previous + BigInt(index) + 1n)) {
        throw new Error(`Incomplete PairCreated page ${page.from}..${page.to}: factory count ${previous}..${count}, ${decoded.length} logs`);
      }
      this.lastCount = { pin: pin.hash, block: page.to, count };
    }
    await this.checkPin(pin);
    return { records: decoded.map((entry) => entry.record), rejected, cursor: page.to.toString(),
      range: { from: page.from, to: page.to } };
  }

  private pairCountAt(blockNumber: bigint): Promise<bigint> {
    if (blockNumber < this.deployment.deployBlock) return Promise.resolve(0n);
    return this.pool.use({ role: "state", needsArchive: true }, (client) => client.readContract({
      address: this.deployment.target.sourceAddress, abi: UNIV2_FACTORY_ABI, functionName: "allPairsLength", blockNumber,
    }));
  }
}
