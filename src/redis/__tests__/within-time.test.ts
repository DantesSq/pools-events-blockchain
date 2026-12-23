import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { RedisClient } from "bun";
import { REDIS_SERVER, TestRedis } from "../__fixtures__/test-redis";
import { withinTime } from "../within-time";

/** as a checkpoint save does: nothing else in the process runs meanwhile */
function busy(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* synchronous work */ }
}

describe("withinTime", () => {
  it("gives the answer of work that settles in time", async () => {
    expect(await withinTime(Bun.sleep(5).then(() => "answer"), 200, "it")).toBe("answer");
  });

  it("passes on the failure of the work itself", async () => {
    await expect(withinTime(Bun.sleep(5).then(() => { throw new Error("refused"); }), 200, "it")).rejects.toThrow("refused");
  });

  it("rejects work that gives no answer, at the limit and not before", async () => {
    for (const limit of [30, 200]) {
      const began = performance.now();
      await expect(withinTime(new Promise(() => {}), limit, "dex Redis")).rejects.toThrow(`dex Redis: no answer within ${limit} ms`);
      const took = performance.now() - began;
      expect(took).toBeGreaterThanOrEqual(limit - 1);
      expect(took).toBeLessThan(limit + 150);
    }
  });

  it("does not call an answer late because the process was busy past the limit", async () => {
    // the answer is due after the limit and long before the process is free again: both timers are ready at once
    const answer = new Promise<string>((resolve) => { setTimeout(() => resolve("answer"), 60); });
    const guarded = withinTime(answer, 30, "it");
    busy(150);
    expect(await guarded).toBe("answer");
  });

  it("still waits when a second busy spell follows the first with nothing read in between", async () => {
    const answer = Promise.withResolvers<string>();
    const guarded = withinTime(answer.promise, 30, "it");
    // due after the limit: it runs right behind the limit's own timer, and the answer can only be read after it
    setTimeout(() => { busy(200); setTimeout(() => answer.resolve("answer"), 0); }, 60);
    busy(100);
    expect(await guarded).toBe("answer");
  });
});

const maybe = REDIS_SERVER ? describe : describe.skip;

maybe("withinTime on a Redis connection", () => {
  const redis = new TestRedis();
  beforeAll(() => redis.start());
  afterAll(() => redis.stop());

  it("reads the answers Redis gave while the process was busy past the limit", async () => {
    const client = new RedisClient(redis.url);
    try {
      await client.connect();
      await client.send("SET", ["key", "value"]);
      for (let trial = 0; trial < 5; trial++) {
        // the publisher's own shape: two commands on one socket, answered in order
        const guarded = withinTime(Promise.all([client.send("WATCH", ["key"]), client.send("GET", ["key"])]), 150, "dex Redis");
        busy(300);
        expect(await guarded).toEqual(["OK", "value"]);
      }
    } finally { client.close(); }
  });

  it("reads the answer to a large transaction after two busy spells in a row", async () => {
    const client = new RedisClient(redis.url);
    try {
      await client.connect();
      for (let trial = 0; trial < 5; trial++) {
        const commands = [["MULTI"], ["HSET", "pools", "pool", "x".repeat(20_000)], ["EXEC"]];
        const guarded = withinTime(Promise.all(commands.map(([name, ...args]) => client.send(name!, args))), 150, "dex Redis");
        setTimeout(() => busy(300), 190);
        busy(300);
        expect((await guarded).at(-1)).toBeArray();
        await Bun.sleep(350);
      }
    } finally { client.close(); }
  });
});
