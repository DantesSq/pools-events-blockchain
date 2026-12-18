import { toHex } from "viem";
import type { BlockHeader } from "../types";

/** A local node's WebSocket side: answers `eth_subscribe` and pushes the headers it is given. */
export class HeadServer {
  readonly methods: string[] = [];
  private readonly server;
  private readonly subscribed = new Set<Bun.ServerWebSocket<unknown>>();
  private readonly first: readonly BlockHeader[];

  /** `first` is pushed right after each subscription. */
  constructor(first: readonly BlockHeader[] = []) {
    this.first = first;
    this.server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: (request, server) => server.upgrade(request) ? undefined : new Response("not a socket", { status: 400 }),
      websocket: {
        message: (socket, message) => this.answer(socket, JSON.parse(String(message))),
        close: (socket) => { this.subscribed.delete(socket); },
      },
    });
  }

  get url(): string {
    return `ws://127.0.0.1:${this.server.port}`;
  }

  get subscribers(): number {
    return this.subscribed.size;
  }

  push(header: BlockHeader): void {
    for (const socket of this.subscribed) this.send(socket, header);
  }

  /** Ends every connection from the server's side; new ones are still taken. */
  drop(): void {
    for (const socket of this.subscribed) socket.close();
  }

  /** Not awaited: Bun's promise never settles once the server itself has closed a socket (1.3.14), though the port is free at once. */
  stop(): void {
    void this.server.stop(true);
  }

  private answer(socket: Bun.ServerWebSocket<unknown>, request: { id: number; method: string }): void {
    this.methods.push(request.method);
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: "0x1" }));
    if (request.method !== "eth_subscribe") return;
    this.subscribed.add(socket);
    for (const header of this.first) this.send(socket, header);
  }

  private send(socket: Bun.ServerWebSocket<unknown>, { number, hash, parentHash, timestamp }: BlockHeader): void {
    const result = { number: toHex(number), hash, parentHash, timestamp: toHex(timestamp ?? 0n) };
    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "eth_subscription", params: { subscription: "0x1", result } }));
  }
}
