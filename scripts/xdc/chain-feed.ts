import { createPublicClient, hexToBigInt, webSocket, type Hash, type Hex, type PublicClient, type Transaction, type WebSocketTransport } from "viem";
import { VALIDATOR_CONTRACTS, xdc } from "./constants";
import { pendingTxOf } from "./pending-tx";
import type { ChainListener, Config } from "./types";

/** One missed round stalls XDC for 60 s, a few hundred times a day, so only a much longer silence means a dead socket. */
const HEAD_SILENCE_MS = 150_000;
const WATCHDOG_MS = 10_000;
const MIN_RESTART_GAP_MS = 15_000;
const LOOKUP_TIMEOUT_MS = 3_000;
const KEEPALIVE_MS = 30_000;

type SocketClient = PublicClient<WebSocketTransport>;

/**
 * viem shares one socket per (url, keepAlive, reconnect) and its transport `key` does not reach that
 * cache, so the keep-alive interval differs by a millisecond per client to give each its own socket.
 */
function socketClient(url: string, index: number): SocketClient {
  return createPublicClient({
    chain: xdc,
    cacheTime: 0,
    transport: webSocket(url, { keepAlive: { interval: KEEPALIVE_MS + index }, retryCount: 0, timeout: LOOKUP_TIMEOUT_MS }),
  });
}

/**
 * Heads and pending transactions from the paid socket. The node pushes hashes only (it refuses the
 * full-body flag), so every hash costs one lookup. Lookups go round-robin over several sockets: on
 * a single one they queue behind the validators' bursts and take 0.8 s instead of 50 ms.
 */
export class ChainFeed {
  private subscriber: SocketClient;
  private lookups: SocketClient[];
  private nextLookup = 0;
  private lastHeadAtMs = Date.now();
  private lastRestartAtMs = 0;
  private restarting = false;
  private hashesSeen = 0;
  private lookupsFailed = 0;

  constructor(private readonly config: Config, private readonly listener: ChainListener) {
    this.subscriber = socketClient(config.wssUrl, 0);
    this.lookups = this.openLookups();
  }

  async start(): Promise<void> {
    await this.subscribe();
    setInterval(() => void this.checkAlive(), WATCHDOG_MS);
  }

  statusLine(): string {
    const headAge = Math.round((Date.now() - this.lastHeadAtMs) / 1000);
    return `socket: head ${headAge} s ago, ${this.hashesSeen} hashes, ${this.lookupsFailed} lookups failed`;
  }

  private openLookups(): SocketClient[] {
    return Array.from({ length: this.config.lookupSockets }, (_, index) => socketClient(this.config.wssUrl, index + 1));
  }

  private async subscribe(): Promise<void> {
    await Promise.all(this.lookups.map((client) => client.getChainId()));
    // transport.subscribe, not watchBlocks: watchBlocks fetches a whole block for every head.
    await this.subscriber.transport.subscribe({
      params: ["newHeads"],
      onData: (data) => this.onHeadPush(data.result),
      onError: (error) => void this.restart(`head subscription: ${error.message.split("\n")[0]}`),
    });
    if (this.lookups.length === 0) return;
    await this.subscriber.transport.subscribe({
      params: ["newPendingTransactions"],
      onData: (data) => this.onHashPush(data.result),
      onError: (error) => void this.restart(`pending subscription: ${error.message.split("\n")[0]}`),
    });
  }

  private onHeadPush(head: { number?: Hex } | undefined): void {
    if (!head?.number) return;
    this.lastHeadAtMs = Date.now();
    this.listener.onHead(hexToBigInt(head.number));
  }

  private onHashPush(hash: unknown): void {
    if (typeof hash !== "string") return;
    this.hashesSeen++;
    void this.lookUp(hash as Hash);
  }

  private async lookUp(hash: Hash): Promise<void> {
    const client = this.lookups[this.nextLookup++ % this.lookups.length]!;
    let tx: Transaction;
    try {
      tx = await client.getTransaction({ hash });
    } catch {
      this.lookupsFailed++;
      return;
    }
    if (tx.to && VALIDATOR_CONTRACTS.has(tx.to.toLowerCase())) return;
    const pending = pendingTxOf(tx);
    if (pending) this.listener.onPendingTransaction(pending, "socket");
  }

  private async checkAlive(): Promise<void> {
    if (Date.now() - this.lastHeadAtMs > HEAD_SILENCE_MS) await this.restart(`no head for ${Math.round((Date.now() - this.lastHeadAtMs) / 1000)} s`);
  }

  private async restart(reason: string): Promise<void> {
    if (this.restarting || Date.now() - this.lastRestartAtMs < MIN_RESTART_GAP_MS) return;
    this.restarting = true;
    this.lastRestartAtMs = Date.now();
    this.listener.onTrouble(`socket feed restarting (${reason})`);
    for (const client of [this.subscriber, ...this.lookups]) await this.close(client);
    this.subscriber = socketClient(this.config.wssUrl, 0);
    this.lookups = this.openLookups();
    try {
      await this.subscribe();
      this.lastHeadAtMs = Date.now();
    } catch {
      // Leaves the silence clock running out again in MIN_RESTART_GAP_MS, when the watchdog retries.
      this.lastHeadAtMs = Date.now() - HEAD_SILENCE_MS + MIN_RESTART_GAP_MS;
    }
    this.restarting = false;
  }

  /** An explicit close is the only thing that removes a socket from viem's cache; without it a new client gets the dead one. */
  private async close(client: SocketClient): Promise<void> {
    try {
      (await client.transport.getRpcClient()).close();
    } catch {
      // already gone
    }
  }
}
