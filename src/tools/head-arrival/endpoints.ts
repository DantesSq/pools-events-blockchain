import { createPublicClient, formatBlock, webSocket, type AbiEvent, type Hash, type RpcBlock } from "viem";
import { createEndpointClient, type EndpointClient } from "@/tracker/providers/endpoint-client";
import { RpcError } from "@/tracker/providers/errors";

export type SeenBlock = { number: number; hash: Hash; timestampMs: number };

/** The three reads the runner makes on a new block, on one endpoint. */
export interface EndpointReads {
  readonly url: string;
  latest(): Promise<SeenBlock>;
  byNumber(number: number): Promise<SeenBlock>;
  /** One key per log, so two answers for a block can be compared. */
  logKeys(hash: Hash): Promise<string[]>;
}

export interface PushFeed {
  /** The block whose slot starts at `slotStart`, if it was pushed. */
  arrival(slotStart: number): { atMs: number; block: SeenBlock } | undefined;
}

/** as the runner's pool: a request that takes longer is given up (D50) */
const REQUEST_TIMEOUT_MS = 5_000;

export class ViemReads implements EndpointReads {
  readonly url: string;
  private readonly client: EndpointClient;
  private readonly events: readonly AbiEvent[];

  constructor(url: string, events: readonly AbiEvent[]) {
    this.url = url;
    this.client = createEndpointClient(url, { timeoutMs: REQUEST_TIMEOUT_MS });
    this.events = events;
  }

  async latest(): Promise<SeenBlock> {
    return seenBlock(await this.client.getBlock({ blockTag: "latest", includeTransactions: false }));
  }

  async byNumber(number: number): Promise<SeenBlock> {
    return seenBlock(await this.client.getBlock({ blockNumber: BigInt(number), includeTransactions: false }));
  }

  async logKeys(hash: Hash): Promise<string[]> {
    const logs = await this.client.getLogs({ events: this.events, blockHash: hash, strict: false });
    return logs.map((log) => `${log.blockHash}:${log.transactionHash}:${log.logIndex}`);
  }
}

/** A `newHeads` subscription: no request per block, and the moment each block was pushed. */
export class HeadSocket implements PushFeed {
  private readonly url: string;
  private readonly arrivals = new Map<number, { atMs: number; block: SeenBlock }>();
  private close: (() => void) | undefined;

  constructor(url: string) {
    this.url = url;
  }

  async open(): Promise<void> {
    const client = createPublicClient({ transport: webSocket(this.url, { retryCount: 0 }) });
    // not `watchBlocks`, which fetches every block it is told of
    await client.transport.subscribe({
      params: ["newHeads"],
      onData: (data) => this.receive(data),
      onError: (error) => console.warn(`[head-arrival] push: ${error instanceof Error ? error.message : String(error)}`),
    });
    const socket = await client.transport.getRpcClient();
    this.close = () => socket.close();
  }

  arrival(slotStart: number) {
    return this.arrivals.get(slotStart);
  }

  stop(): void {
    this.close?.();
  }

  private receive(data: unknown): void {
    const atMs = Date.now();
    const header = (data as { result?: RpcBlock }).result;
    if (!header) return;
    const block = seenBlock(formatBlock(header));
    if (!this.arrivals.has(block.timestampMs)) this.arrivals.set(block.timestampMs, { atMs, block });
  }
}

function seenBlock(block: { number: bigint | null; hash: Hash | null; timestamp: bigint }): SeenBlock {
  if (block.number === null || block.hash === null) {
    throw new RpcError("Head request did not return a mined block", { method: "eth_getBlockByNumber", knownKind: "behind-head" });
  }
  return { number: Number(block.number), hash: block.hash, timestampMs: Number(block.timestamp) * 1000 };
}
