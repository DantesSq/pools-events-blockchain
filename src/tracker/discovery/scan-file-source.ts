import { scanFileCoverage, scanFilePage, type ScanFile } from "../db/repositories/scan-file";
import { canonicalHeader, checkPin } from "../logs/canonical";
import type { BlockInterval } from "../logs/intervals";
import type { RpcPool } from "../providers/pool";
import { confirmedPin } from "./pin";
import { discoveryStreamId } from "./run";
import { scanRowRecord } from "./scan-file-record";
import type { DiscoveryDeployment } from "./targets";
import type { BlockOrderedSource, BlockRef, DiscoveryPage, RegistryRecord } from "./types";

const DEFAULT_PAGE_ROWS = 5_000;

/**
 * One deployment's pool history from a scan file another tool made, where reading the chain again
 * would cost hundreds of thousands of pages. The file holds decoded pools, not logs: no block hash
 * and no v2 pair count, so it cannot stand in for a log source and its v2 pages carry no count
 * proof of their own. Whoever runs it treats its pages as an indexer's: discovery coverage only,
 * the factory's count at the pin for v2, and sampled windows against the chain.
 *
 * A page earns coverage for every block in it, empty ones too, so the source never answers for a
 * block the scan did not read: the pin stops at the scan's last block.
 */
export class ScanFileDiscoverySource implements BlockOrderedSource {
  readonly id = "logs";
  private readonly file: ScanFile;
  private readonly pool: RpcPool;
  private readonly deployment: DiscoveryDeployment;
  private readonly confirmations: number;
  private readonly pageRows: number;
  private readonly log: Pick<Console, "warn">;
  private readonly streamId: string;
  private readonly vouched: BlockInterval & { protocol: string };

  constructor(options: {
    file: ScanFile;
    pool: RpcPool;
    deployment: DiscoveryDeployment;
    confirmations: number;
    pageRows?: number;
    log?: Pick<Console, "warn">;
  }) {
    const { file, pool, deployment, confirmations, pageRows = DEFAULT_PAGE_ROWS, log = console } = options;
    if (!Number.isSafeInteger(confirmations) || confirmations < 0) throw new Error("Invalid discovery confirmations");
    if (!Number.isSafeInteger(pageRows) || pageRows < 1) throw new Error("Invalid scan file page size");
    this.file = file;
    this.pool = pool;
    this.deployment = deployment;
    this.confirmations = confirmations;
    this.pageRows = pageRows;
    this.log = log;
    this.streamId = discoveryStreamId(deployment.target);
    this.vouched = scanFileCoverage(file, deployment.target.family, deployment.target.sourceAddress);
    if (this.vouched.from > deployment.deployBlock) {
      throw new Error(`Scan file starts at block ${this.vouched.from}, after the deployment's first block ${deployment.deployBlock}`);
    }
    if (this.vouched.to < deployment.deployBlock) {
      throw new Error(`Scan file ends at block ${this.vouched.to}, before the deployment's first block ${deployment.deployBlock}`);
    }
  }

  /** The scan's last block, or the confirmed head when the scan is newer than that. */
  async pin(): Promise<BlockRef> {
    const confirmed = await confirmedPin(this.pool, this.confirmations, this.deployment.deployBlock);
    if (confirmed.number <= this.vouched.to) return confirmed;
    const { number, hash } = await canonicalHeader(this.pool, this.vouched.to);
    return { number, hash };
  }

  checkPin(pin: BlockRef): Promise<void> {
    return checkPin(this.pool, pin, [], "Scan file pin");
  }

  async page({ from, to, pin }: { from: bigint; to: bigint; pin: BlockRef }): Promise<DiscoveryPage & { range: BlockInterval }> {
    if (from < this.deployment.deployBlock || from > to || to > pin.number) throw new Error("Invalid discovery interval");
    // a pin parked by a run on the chain's endpoints may sit above what the scan read
    if (to > this.vouched.to) throw new Error(`Scan file was read to block ${this.vouched.to}, not to ${to}`);
    const page = scanFilePage(this.file, this.vouched.protocol, { from, to }, this.pageRows);
    const records: RegistryRecord[] = [];
    let rejected = 0;
    for (const row of page.rows) {
      try {
        records.push(scanRowRecord(this.deployment, row));
      } catch (error) {
        rejected++;
        this.log.warn(`[discovery] ${this.streamId}: REJECTED scan row ${String(row.tx)}:${row.logIndex}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { records, rejected, cursor: page.to.toString(), range: { from, to: page.to } };
  }
}
