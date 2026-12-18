import { createPublicClient, formatBlock, webSocket, type PublicClient, type RpcBlock, type WebSocketTransport } from "viem";
import { headerFrom } from "./head-tracker";
import type { BlockHeader } from "./types";

type SocketClient = PublicClient<WebSocketTransport>;

export interface HeadListener {
  onHead(header: BlockHeader): void;
  /** May be called more than once for one failure. */
  onLost(reason: string): void;
}

/** One connection that pushes heads; a new one is made for every attempt. */
export interface HeadConnection {
  open(listener: HeadListener): Promise<void>;
  close(): void;
}

/**
 * Every new header as it is pushed: not viem's `watchBlocks`, which fetches each block it is told
 * of. An answer that is no header counts as a lost subscription, as an exception here would be
 * thrown into the socket's own event handler.
 */
export async function subscribeHeads(client: SocketClient, onBlock: (block: ReturnType<typeof formatBlock>) => void, onLost: (reason: string) => void): Promise<void> {
  await client.transport.subscribe({
    params: ["newHeads"],
    onData: (data) => {
      const header = (data as { result?: RpcBlock }).result;
      if (!header) return;
      try { onBlock(formatBlock(header)); }
      catch (error) { onLost(errorText(error)); }
    },
    onError: (error) => onLost(errorText(error)),
  });
}

/** viem's own reconnection and pings are off: `SocketFeed` decides when a socket is dead and when to try again. */
export class HeadSocket implements HeadConnection {
  private readonly client: SocketClient;
  private socket: ReturnType<SocketClient["transport"]["getRpcClient"]> | undefined;

  constructor(url: string) {
    this.client = createPublicClient({ transport: webSocket(url, { keepAlive: false, reconnect: false, retryCount: 0 }) });
  }

  async open(listener: HeadListener): Promise<void> {
    this.socket = this.client.transport.getRpcClient();
    await this.socket;
    await subscribeHeads(this.client, (block) => listener.onHead(headerFrom(block, "eth_subscribe")), (reason) => listener.onLost(reason));
  }

  /** Needed after a loss too: viem keeps a dead socket in its cache and hands it to the next client of this URL until it is closed. */
  close(): void {
    this.socket?.then((socket) => socket.close(), () => {});
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
