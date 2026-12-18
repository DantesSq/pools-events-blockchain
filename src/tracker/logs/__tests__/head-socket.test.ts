import { afterEach, describe, expect, it } from "bun:test";
import { hash } from "../../discovery/__tests__/creation-fixtures";
import { HeadSocket } from "../head-socket";
import { SocketFeed } from "../socket-feed";
import type { BlockHeader } from "../types";
import { HeadServer } from "./head-server";

const header = (number: number): BlockHeader => ({ number: BigInt(number), hash: hash(`a:${number}`), parentHash: hash(`a:${number - 1}`), timestamp: 1_800_000_000n });

const servers: HeadServer[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.stop(); });

function serve(): HeadServer {
  const server = new HeadServer();
  servers.push(server);
  return server;
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("It never happened");
    await Bun.sleep(5);
  }
}

describe("a head subscription over a real socket", () => {
  it("gives each pushed header without fetching its block, and closes", async () => {
    const server = serve();
    const heads: BlockHeader[] = [];
    const socket = new HeadSocket(server.url);
    await socket.open({ onHead: (head) => { heads.push(head); }, onLost: () => {} });
    server.push(header(5));
    server.push(header(6));
    await until(() => heads.length === 2);
    expect(heads).toEqual([header(5), header(6)]);
    expect(server.methods).toEqual(["eth_subscribe"]);
    socket.close();
    await until(() => server.subscribers === 0);
  });

  it("reports a connection the server ended, and one that is refused", async () => {
    const server = serve();
    const lost: string[] = [];
    const socket = new HeadSocket(server.url);
    await socket.open({ onHead: () => {}, onLost: (reason) => { lost.push(reason); } });
    server.drop();
    await until(() => lost.length > 0);
    socket.close();

    const { url } = server;
    server.stop();
    await expect(new HeadSocket(url).open({ onHead: () => {}, onLost: () => {} })).rejects.toThrow();
  });

  it("gets heads again through the feed after the server ended the connection", async () => {
    const server = serve();
    const clock = { now: 0 };
    const feed = new SocketFeed({ sockets: [{ url: server.url, probedAt: "2026-12-17" }], keepBlocks: 10, now: () => clock.now, log: { warn: () => {} } });
    feed.check();
    await until(() => server.subscribers === 1);
    server.push(header(5));
    await until(() => feed.newest()?.number === 5n);
    server.drop();
    await until(() => !feed.status()[0]!.open);
    clock.now += 5_000;
    feed.check();
    await until(() => server.subscribers === 1);
    server.push(header(6));
    await until(() => feed.newest()?.number === 6n);
    expect(feed.status()[0]).toMatchObject({ open: true, heads: 2, losses: 1 });
    feed.close();
    await until(() => server.subscribers === 0);
  });
});
