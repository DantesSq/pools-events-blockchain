import { describe, expect, it } from "bun:test";
import { StreamFreshness } from "../status";
import { branch, hash } from "./fixtures/chain";

describe("state freshness", () => {
  it("requires both cursor height and hash to match before becoming fresh", () => {
    const status = new StreamFreshness();
    const head = branch(12)[12]!;
    expect(status.read()).toEqual({ stale: true, reason: "initializing" });
    expect(() => status.markFresh({ number: 11n, hash: head.hash }, head)).toThrow("must match");
    expect(() => status.markFresh({ number: 12n, hash: hash("orphan") }, head)).toThrow("must match");
    expect(status.read()).toEqual({ stale: true, reason: "initializing" });
    status.markFresh(head, head);
    expect(status.read()).toEqual({ stale: false, head: { number: head.number, hash: head.hash } });
  });

  it("owns an immutable copy of the verified head and preserves prior status observations", () => {
    const status = new StreamFreshness();
    const head = { ...branch(12)[12]! };
    status.markFresh(head, head);
    const fresh = status.read();
    head.number = 99n;
    head.hash = hash("changed");
    expect(Object.isFrozen(fresh)).toBe(true);
    if (fresh.stale) throw new Error("Expected fresh status");
    expect(Object.isFrozen(fresh.head)).toBe(true);
    expect(fresh.head.number).toBe(12n);
    status.markStale("head-moved");
    expect(status.read()).toEqual({ stale: true, reason: "head-moved" });
    expect(fresh.stale).toBe(false);
  });

  it("compares hashes without depending on hex letter case", () => {
    const status = new StreamFreshness();
    const head = branch(12)[12]!;
    const upper = `0x${head.hash.slice(2).toUpperCase()}` as typeof head.hash;
    status.markFresh({ ...head, hash: upper }, head);
    expect(status.read()).toMatchObject({ stale: false, head: { hash: head.hash } });
  });
});
