import { describe, expect, it } from "bun:test";
import { HEAD_TTL_MS, type StreamId, type WireHead } from "@/redis/contract";
import type { NormalizedChain } from "@/types/chains";
import { ChainWatch } from "../chain-watch";
import type { Coverage } from "../coverage";
import type { SendOutcome } from "../telegram";
import { Watcher } from "../watcher";

const STREAMS = [{ id: "v2", label: "v2" }, { id: "v3", label: "v3" }, { id: "v4:0xmanager", label: "v4:uniswap" }];
const CHECK_MS = 15_000;
const HOLD = 120_000;
/** 08:00 UTC, an hour before the daily message */
const START = Date.UTC(2026, 11, 8, 8, 0, 0);
const quiet = { info() {}, warn() {} };

/** a tracker publishing every check, a Redis whose records expire, and a database of coverage */
class World {
  publishing = true;
  /** the tracker rewrites its heads without a new block, as when its view is stuck */
  frozen = false;
  redisDown = false;
  databaseDown = false;
  /** blocks discovery stands behind the head, per deployment */
  readonly lag = new Map([["v2:uniswap", 33], ["v3:uniswap", 33]]);
  block = 1_000;
  private blockTime = 0;
  private readonly records = new Map<StreamId, WireHead>();

  advance(now: number): void {
    for (const [stream, record] of this.records) if (now - record.publishedAt >= HEAD_TTL_MS) this.records.delete(stream);
    if (!this.publishing) return;
    if (!this.frozen) {
      this.block++;
      this.blockTime = Math.floor(now / 1000) - 12;
    }
    for (const { id } of STREAMS) {
      this.records.set(id, { v: 1, epoch: 1, stream: id, block: this.block, hash: "0x01", blockTime: this.blockTime, publishedAt: now, pools: 5 });
    }
  }

  async read(_chain: string, streams: readonly StreamId[]): Promise<Map<StreamId, WireHead | null>> {
    if (this.redisDown) throw new Error("Connection refused");
    return new Map(streams.map((stream) => [stream, this.records.get(stream) ?? null]));
  }

  coverage(): Coverage[] {
    if (this.databaseDown) throw new Error("unable to open database file");
    return [...this.lag].map(([deployment, lag]) => ({ deployment, coveredTo: this.block - lag }));
  }
}

class Phone {
  readonly received: string[] = [];
  reachable = true;

  async send(text: string): Promise<SendOutcome> {
    if (!this.reachable) return { ok: false, reason: "no answer" };
    this.received.push(text);
    return { ok: true };
  }

  /** what arrived since the last look */
  take(): string[] {
    return this.received.splice(0);
  }
}

class Setup {
  readonly world = new World();
  readonly phone = new Phone();
  now = START;
  readonly watcher: Watcher;

  constructor(chains: NormalizedChain[] = ["ETH"]) {
    this.watcher = new Watcher({
      chains: chains.map((chain) => new ChainWatch({ chain, streams: STREAMS, allowedLag: 42, holdMs: HOLD, remindEveryMs: 1_800_000, startedAt: START, log: quiet })),
      holdMs: HOLD, dailyHourUtc: 9, now: () => this.now, log: quiet,
      sources: { heads: this.world, coverage: () => this.world.coverage() },
      send: (text) => this.phone.send(text),
    });
  }

  /** one check every 15 s for `ms`, the world moving before each */
  async run(ms: number): Promise<void> {
    for (const end = this.now + ms; this.now < end;) {
      this.now += CHECK_MS;
      this.world.advance(this.now);
      await this.watcher.tick();
    }
  }

  async started(): Promise<void> {
    this.world.advance(this.now);
    await this.watcher.tick();
    this.phone.take();
  }
}

describe("the watcher", () => {
  it("starts with where each stream and discovery stand, then stays quiet while all is well", async () => {
    const setup = new Setup();
    setup.world.advance(setup.now);
    await setup.watcher.tick();
    expect(setup.phone.take()).toEqual([
      "[dex-v3 watcher] started, alerts after 2m 00s\nETH: v2 1001, v3 1001, v4:uniswap 1001; discovery at most 33 blocks behind",
    ]);
    await setup.run(30 * 60_000);
    expect(setup.phone.take()).toEqual([]);
  });

  it("tells a stopped tracker two minutes after its last publish, in one message, and its return", async () => {
    const setup = new Setup();
    await setup.started();
    const stoppedAt = setup.now;
    setup.world.publishing = false;
    await setup.run(HOLD - CHECK_MS);
    expect(setup.phone.take()).toEqual([]);
    await setup.run(CHECK_MS);
    expect(setup.now - stoppedAt).toBe(HOLD);
    expect(setup.phone.take()).toEqual([[
      "[dex-v3 ETH]",
      "ALERT v2: nothing published for 2m 00s, last block 1001",
      "ALERT v3: nothing published for 2m 00s, last block 1001",
      "ALERT v4:uniswap: nothing published for 2m 00s, last block 1001",
    ].join("\n")]);
    await setup.run(5 * 60_000);
    expect(setup.phone.take()).toEqual([]);
    setup.world.publishing = true;
    await setup.run(CHECK_MS);
    expect(setup.phone.take()).toEqual([["[dex-v3 ETH]", "OK v2, after 7m 15s", "OK v3, after 7m 15s", "OK v4:uniswap, after 7m 15s"].join("\n")]);
  });

  it("tells a tracker that still publishes while its block does not move", async () => {
    const setup = new Setup();
    await setup.started();
    setup.world.frozen = true;
    await setup.run(HOLD - CHECK_MS);
    expect(setup.phone.take()).toEqual([]);
    await setup.run(CHECK_MS);
    expect(setup.phone.take()).toEqual([[
      "[dex-v3 ETH]",
      "ALERT v2: block 1001 is 2m 12s old, no newer one",
      "ALERT v3: block 1001 is 2m 12s old, no newer one",
      "ALERT v4:uniswap: block 1001 is 2m 12s old, no newer one",
    ].join("\n")]);
    setup.world.frozen = false;
    await setup.run(CHECK_MS);
    expect(setup.phone.take()).toEqual([["[dex-v3 ETH]", "OK v2, after 2m 27s", "OK v3, after 2m 27s", "OK v4:uniswap, after 2m 27s"].join("\n")]);
  });

  it("sends one message per chain with news", async () => {
    const setup = new Setup(["ETH", "BASE"]);
    setup.world.advance(setup.now);
    await setup.watcher.tick();
    expect(setup.phone.take()).toEqual([[
      "[dex-v3 watcher] started, alerts after 2m 00s",
      "ETH: v2 1001, v3 1001, v4:uniswap 1001; discovery at most 33 blocks behind",
      "BASE: v2 1001, v3 1001, v4:uniswap 1001; discovery at most 33 blocks behind",
    ].join("\n")]);
    setup.world.publishing = false;
    await setup.run(HOLD);
    const received = setup.phone.take();
    expect(received.map((message) => message.split("\n")[0])).toEqual(["[dex-v3 ETH]", "[dex-v3 BASE]"]);
    expect(received.map((message) => message.split("\n").length)).toEqual([4, 4]);
  });

  it("keeps what it last read while Redis is down, so nothing is taken as recovered", async () => {
    const setup = new Setup();
    await setup.started();
    setup.world.redisDown = true;
    setup.world.publishing = false;
    // the streams' silence dates from their last record; Redis's from the first check that failed
    await setup.run(HOLD);
    expect(setup.phone.take()).toEqual([[
      "[dex-v3 ETH]",
      "ALERT v2: nothing published for 2m 00s, last block 1001",
      "ALERT v3: nothing published for 2m 00s, last block 1001",
      "ALERT v4:uniswap: nothing published for 2m 00s, last block 1001",
    ].join("\n")]);
    await setup.run(CHECK_MS);
    expect(setup.phone.take()).toEqual(["[dex-v3 ETH]\nALERT Redis: not answering"]);
    await setup.run(10 * 60_000);
    expect(setup.phone.take()).toEqual([]);
    setup.world.redisDown = false;
    setup.world.publishing = true;
    await setup.run(CHECK_MS);
    expect(setup.phone.take()).toEqual([[
      "[dex-v3 ETH]", "OK Redis, after 12m 15s", "OK v2, after 12m 30s", "OK v3, after 12m 30s", "OK v4:uniswap, after 12m 30s",
    ].join("\n")]);
  });

  it("tells discovery standing too far behind for two minutes, and not a shorter lag", async () => {
    const setup = new Setup();
    await setup.started();
    setup.world.lag.set("v3:uniswap", 50);
    await setup.run(HOLD - CHECK_MS);
    setup.world.lag.set("v3:uniswap", 33);
    await setup.run(CHECK_MS);
    expect(setup.phone.take()).toEqual([]);
    setup.world.lag.set("v3:uniswap", 50);
    await setup.run(HOLD + CHECK_MS);
    expect(setup.phone.take()).toEqual(["[dex-v3 ETH]\nALERT discovery v3:uniswap: covered to block 968, 50 blocks behind the head"]);
  });

  it("tells a database it cannot read, and judges discovery by its last reading meanwhile", async () => {
    const setup = new Setup();
    await setup.started();
    setup.world.databaseDown = true;
    await setup.run(HOLD + CHECK_MS);
    expect(setup.phone.take()).toEqual(["[dex-v3 ETH]\nALERT database: cannot be read"]);
    // the last coverage read stands still while the head moves on: past 42 blocks at the 10th check, told two minutes later
    await setup.run(HOLD);
    expect(setup.phone.take()).toEqual([]);
    await setup.run(CHECK_MS);
    expect(setup.phone.take()).toEqual([
      "[dex-v3 ETH]\nALERT discovery v2:uniswap: covered to block 968, 51 blocks behind the head\nALERT discovery v3:uniswap: covered to block 968, 51 blocks behind the head",
    ]);
  });

  it("keeps a message Telegram did not take and sends it, in order, at a later check", async () => {
    const setup = new Setup();
    await setup.started();
    setup.phone.reachable = false;
    setup.world.publishing = false;
    await setup.run(HOLD + 5 * CHECK_MS);
    setup.world.publishing = true;
    await setup.run(CHECK_MS);
    expect(setup.phone.take()).toEqual([]);
    setup.phone.reachable = true;
    await setup.run(CHECK_MS);
    const received = setup.phone.take();
    expect(received).toHaveLength(2);
    expect(received[0]).toStartWith("[dex-v3 ETH]\nALERT v2: nothing published for 2m 00s");
    expect(received[1]).toStartWith("[dex-v3 ETH]\nOK v2, after 3m 30s");
  });

  it("reminds of a problem every half hour while it lasts", async () => {
    const setup = new Setup();
    await setup.started();
    setup.world.publishing = false;
    await setup.run(HOLD);
    setup.phone.take();
    await setup.run(30 * 60_000);
    expect(setup.phone.take()).toEqual([[
      "[dex-v3 ETH]",
      "STILL v2: nothing published for 32m 00s, last block 1001",
      "STILL v3: nothing published for 32m 00s, last block 1001",
      "STILL v4:uniswap: nothing published for 32m 00s, last block 1001",
    ].join("\n")]);
  });

  it("says it is still watching once a day at the hour", async () => {
    const setup = new Setup();
    await setup.started();
    await setup.run(60 * 60_000 - CHECK_MS);
    expect(setup.phone.take()).toEqual([]);
    await setup.run(CHECK_MS);
    expect(setup.phone.take()).toEqual(["[dex-v3 watcher] still watching\nETH: v2 1241, v3 1241, v4:uniswap 1241; discovery at most 33 blocks behind"]);
    await setup.run(23 * 60 * 60_000);
    expect(setup.phone.take()).toEqual([]);
    await setup.run(60 * 60_000);
    expect(setup.phone.take()).toHaveLength(1);
  });

  it("does not repeat the daily message the day it starts after the hour", async () => {
    const setup = new Setup();
    setup.now = Date.UTC(2026, 11, 8, 10, 0, 0);
    await setup.started();
    await setup.run(60 * 60_000);
    expect(setup.phone.take()).toEqual([]);
  });
});
