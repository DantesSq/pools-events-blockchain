import { describe, expect, it } from "bun:test";
import { hash } from "../../discovery/__tests__/creation-fixtures";
import type { HeadConnection, HeadListener } from "../head-socket";
import { SocketFeed } from "../socket-feed";
import type { BlockHeader } from "../types";

const A = "wss://a.example";
const B = "wss://b.example/ws";
const header = (number: number, label = "a", parent = `${label}:${number - 1}`): BlockHeader =>
  ({ number: BigInt(number), hash: hash(`${label}:${number}`), parentHash: hash(parent) });

class FakeConnection implements HeadConnection {
  readonly url: string;
  listener: HeadListener | undefined;
  closed = 0;
  refuse: string | undefined;
  constructor(url: string) { this.url = url; }
  async open(listener: HeadListener): Promise<void> {
    this.listener = listener;
    if (this.refuse) throw new Error(this.refuse);
  }
  close(): void { this.closed++; }
}

function setup(urls = [A, B], keepBlocks = 10) {
  const clock = { now: 1_000_000 };
  const made: FakeConnection[] = [];
  const state: { refuse: string | undefined } = { refuse: undefined };
  const warnings: string[] = [];
  const feed = new SocketFeed({
    sockets: urls.map((url) => ({ url, probedAt: "2026-12-17" })), keepBlocks, now: () => clock.now,
    log: { warn: (message: string) => { warnings.push(message); } },
    connect: (url) => {
      const connection = new FakeConnection(url);
      connection.refuse = state.refuse;
      made.push(connection);
      return connection;
    },
  });
  const tick = (ms: number) => { clock.now += ms; feed.check(); };
  const latest = (url: string) => made.filter((connection) => connection.url === url).at(-1)!;
  return { feed, clock, made, state, warnings, tick, push: (url: string, head: BlockHeader) => latest(url).listener!.onHead(head), latest };
}

describe("pushed headers", () => {
  it("keeps each header with every operator that pushed it", () => {
    const t = setup();
    t.feed.check();
    expect(t.made.map(({ url }) => url)).toEqual([A, B]);
    t.push(A, header(5));
    expect(t.feed.header(header(5).hash)).toEqual({ header: header(5), hosts: new Set(["a.example"]) });
    t.push(B, header(5));
    expect([...t.feed.header(header(5).hash)!.hosts]).toEqual(["a.example", "b.example"]);
    expect(t.feed.header(header(6).hash)).toBeUndefined();
    expect(t.feed.newest()).toEqual({ number: 5n, at: t.clock.now });
  });

  it("does not count an operator that gives the same hash other fields", () => {
    const t = setup();
    t.feed.check();
    t.push(A, header(5));
    t.push(B, { ...header(5), parentHash: hash("elsewhere") });
    expect([...t.feed.header(header(5).hash)!.hosts]).toEqual(["a.example"]);
  });

  it("keeps both blocks of a fork and headers that come out of order, and lets old ones go", () => {
    const t = setup([A], 3);
    t.feed.check();
    for (const head of [header(6), header(5), header(6, "fork", "a:5"), header(7)]) t.push(A, head);
    for (const head of [header(5), header(6), header(6, "fork", "a:5"), header(7)]) expect(t.feed.header(head.hash)?.header).toEqual(head);
    t.push(A, header(9));
    expect(t.feed.header(header(5).hash)).toBeUndefined();
    expect(t.feed.header(header(6).hash)).toBeDefined();
  });
});

describe("keeping the sockets open", () => {
  it("opens a closed socket again after 5 s, doubling to a minute while no head comes", () => {
    const t = setup([A]);
    t.feed.check();
    const waits: number[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      t.latest(A).listener!.onLost("closed");
      const before = t.made.length;
      let waited = 0;
      while (t.made.length === before) { t.tick(1_000); waited += 1_000; }
      waits.push(waited);
    }
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    expect(t.made.slice(0, -1).every(({ closed }) => closed === 1)).toBe(true);
    // a head ends the waiting
    t.push(A, header(5));
    t.latest(A).listener!.onLost("closed");
    const before = t.made.length;
    t.tick(5_000);
    expect(t.made).toHaveLength(before + 1);
  });

  it("gives up a socket that has been quiet for 15 s and keeps the other", () => {
    const t = setup();
    t.feed.check();
    t.tick(14_000);
    t.push(B, header(5));
    expect(t.latest(A).closed).toBe(0);
    t.tick(1_000);
    expect(t.latest(A).closed).toBe(1);
    expect(t.latest(B).closed).toBe(0);
    expect(t.feed.status()).toEqual([
      { url: A, open: false, heads: 0, losses: 1, lastLoss: "no head for 15000 ms" },
      { url: B, open: true, heads: 1, losses: 0, lastLoss: undefined },
    ]);
    expect(t.warnings).toEqual(["[heads] a.example: no head for 15000 ms; opening it again in 5000 ms"]);
  });

  it("counts a refused connection as a loss, once, however often it is reported", async () => {
    const t = setup([A]);
    t.state.refuse = "refused";
    t.feed.check();
    await Promise.resolve();
    await Promise.resolve();
    t.made[0]!.listener!.onLost("and again");
    expect(t.feed.status()[0]).toMatchObject({ open: false, losses: 1, lastLoss: "refused" });
  });

  it("ignores what a given-up connection still says", () => {
    const t = setup([A]);
    t.feed.check();
    const old = t.latest(A);
    old.listener!.onLost("closed");
    old.listener!.onHead(header(5));
    expect(t.feed.newest()).toBeUndefined();
    t.tick(5_000);
    old.listener!.onLost("closed late");
    expect(t.feed.status()[0]).toMatchObject({ open: true, losses: 1 });
  });

  it("closes every socket and opens none after its own close", () => {
    const t = setup();
    t.feed.check();
    t.feed.close();
    t.tick(120_000);
    expect(t.made.map(({ closed }) => closed)).toEqual([1, 1]);
    expect(t.feed.status().some(({ open }) => open)).toBe(false);
  });
});
