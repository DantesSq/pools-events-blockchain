import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { NATIVE_CURRENCY } from "@/pools/v4/core/abi";
import { createManualSource, manualTokenFile } from "@/sources/manual";
import type { TokenEntry, TokenRole, TokenSource } from "@/sources/types";
import { defaultWhitelistConfig } from "../config";
import { openTrackerDb, type TrackerDb } from "../../db/open";
import { migrate } from "../../db/migrate";
import { listWhitelistRows } from "../../db/repositories/whitelist";
import { createWhitelistManager, type WhitelistChange, type WhitelistConfig } from "../manager";

/** Synthetic addresses on purpose — identity is (chain, address), and no real token is implied. */
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const WRAPPED = addr(0xee);
const [A, B, C, D, E] = [addr(1), addr(2), addr(3), addr(4), addr(5)] as const;

const HOUR = 3_600_000;
const quiet = { info() {}, warn() {}, error() {} };

/** A source whose next answer the test controls: a set, or an error to throw. */
function fakeSource(id: string) {
  let next: unknown = [];
  const source: TokenSource = {
    id,
    refreshMs: 60_000,
    async fetch() {
      if (next instanceof Error) throw next;
      return next as TokenEntry[];
    },
  };
  return {
    source,
    returns(...entries: [Address, TokenRole?][]) {
      next = entries.map(([address, role = "target"]) => ({ chain: "ETH", address, role }));
    },
    returnsRaw(payload: unknown) {
      next = payload;
    },
    fails() {
      next = new Error("source is down");
    },
  };
}

function setup(overrides: Partial<WhitelistConfig> = {}, db: TrackerDb = openTrackerDb(":memory:")) {
  migrate(db);
  const manual = fakeSource("manual");
  const binance = fakeSource("binance");
  const clock = { now: 1_000_000 };
  const changes: WhitelistChange[] = [];
  const config: WhitelistConfig = {
    chain: "ETH",
    wrappedNative: WRAPPED,
    gracePeriodMs: 24 * HOUR,
    massRemovalThreshold: 0.3,
    sources: { manual: { enabled: true }, binance: { enabled: true } },
    ...overrides,
  };
  const manager = createWhitelistManager({
    db,
    config,
    sources: [manual.source, binance.source],
    now: () => clock.now,
    log: quiet,
  });
  manager.onChanged((change) => changes.push(change));
  const roles = () =>
    Object.fromEntries([...manager.effective().tokens].map(([address, t]) => [address, t.role]));
  return { db, manager, manual, binance, clock, changes, roles, config };
}

describe("effective whitelist", () => {
  it("is the union across sources, with provenance kept per source", async () => {
    const t = setup();
    t.manual.returns([A], [B]);
    t.binance.returns([B], [C]);
    await t.manager.refresh("manual");
    await t.manager.refresh("binance");

    expect(t.roles()).toEqual({ [A]: "target", [B]: "target", [C]: "target" });
    expect(t.manager.effective().tokens.get(B)!.sources.sort()).toEqual(["binance", "manual"]);
    expect(listWhitelistRows(t.db, "ETH")).toHaveLength(4); // one row per token PER SOURCE
  });

  it("deny wins over any allow, from any source", async () => {
    const t = setup();
    t.manual.returns([A, "deny"]);
    t.binance.returns([A], [B]);
    await t.manager.refresh("manual");
    await t.manager.refresh("binance");

    expect(t.roles()).toEqual({ [B]: "target" });
    expect(t.manager.effective().denied.has(A)).toBe(true);
  });

  it("a manual hub beats a target listing from another source", async () => {
    const t = setup();
    t.binance.returns([A], [B]);
    t.manual.returns([A, "hub"]);
    await t.manager.refresh("binance");
    await t.manager.refresh("manual");

    expect(t.roles()).toEqual({ [A]: "hub", [B]: "target" });
  });

  it("whitelisting the wrapped native makes address(0) eligible, with the same role", async () => {
    const t = setup();
    t.manual.returns([WRAPPED, "hub"]);
    await t.manager.refresh("manual");

    const native = t.manager.effective().tokens.get(NATIVE_CURRENCY)!;
    expect(native.role).toBe("hub");
    expect(native.aliasOf).toBe(WRAPPED);
  });

  it("marks a stablecoin on the manual list's word only, and the native alias with its wrapped token", async () => {
    const t = setup();
    t.manual.returnsRaw([
      { chain: "ETH", address: A, role: "hub", meta: { stablecoin: true } },
      { chain: "ETH", address: WRAPPED, role: "hub", meta: { stablecoin: true } },
      { chain: "ETH", address: B, role: "hub" },
    ]);
    t.binance.returnsRaw([{ chain: "ETH", address: B, role: "target", meta: { stablecoin: true } }]);
    await t.manager.refresh("manual");
    await t.manager.refresh("binance");

    const { tokens } = t.manager.effective();
    expect(tokens.get(A)!.stablecoin).toBe(true);
    expect(tokens.get(NATIVE_CURRENCY)!.stablecoin).toBe(true);
    expect(tokens.get(B)!.stablecoin).toBeUndefined();
  });

  it("does not alias the native asset when the wrapped token is denied or absent", async () => {
    const t = setup();
    t.manual.returns([WRAPPED, "deny"], [A]);
    t.binance.returns([WRAPPED]);
    await t.manager.refresh("manual");
    await t.manager.refresh("binance");

    expect(t.roles()).toEqual({ [A]: "target" });
  });

  it("is read from the database alone — a new process needs no source to boot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "whitelist-"));
    const path = join(dir, "eth.db");
    const first = setup({}, openTrackerDb(path));
    first.manual.returns([A, "hub"], [B]);
    await first.manager.refresh("manual");
    first.db.close();

    const rebooted = setup({}, openTrackerDb(path));
    rebooted.manual.fails();
    rebooted.binance.fails();
    expect(rebooted.roles()).toEqual({ [A]: "hub", [B]: "target" });
    rebooted.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("ignores a disabled source without deleting what it had reported", async () => {
    const t = setup();
    t.binance.returns([A]);
    await t.manager.refresh("binance");

    const disabled = createWhitelistManager({
      db: t.db,
      config: { ...t.config, sources: { manual: { enabled: true }, binance: { enabled: false } } },
      sources: [t.binance.source],
      log: quiet,
    });
    expect(disabled.effective().tokens.size).toBe(0);
    expect(await disabled.refresh("binance")).toEqual({ status: "disabled" });
    expect(listWhitelistRows(t.db, "ETH", "binance")).toHaveLength(1);
  });
});

describe("a bad refresh changes nothing", () => {
  async function seeded() {
    const t = setup();
    t.binance.returns([A], [B], [C]);
    await t.manager.refresh("binance");
    t.changes.length = 0;
    return t;
  }
  const expectUntouched = (t: Awaited<ReturnType<typeof seeded>>) => {
    expect(t.roles()).toEqual({ [A]: "target", [B]: "target", [C]: "target" });
    expect(listWhitelistRows(t.db, "ETH").every((row) => row.absentSince === null)).toBe(true);
    expect(t.changes).toEqual([]);
  };

  it("failed", async () => {
    const t = await seeded();
    t.binance.fails();
    expect((await t.manager.refresh("binance")).status).toBe("failed");
    expectUntouched(t);
  });

  it("empty", async () => {
    const t = await seeded();
    t.binance.returns();
    expect((await t.manager.refresh("binance")).status).toBe("empty");
    expectUntouched(t);
  });

  it("only other chains' tokens — empty FOR THIS CHAIN", async () => {
    const t = await seeded();
    t.binance.returnsRaw([{ chain: "BSC", address: D, role: "target" }]);
    expect((await t.manager.refresh("binance")).status).toBe("empty");
    expectUntouched(t);
  });

  it("malformed: not an array, a checksummed address, an unknown role", async () => {
    const t = await seeded();
    for (const payload of [
      { tokens: [] },
      [{ chain: "ETH", address: "0xABCDEF0000000000000000000000000000000001", role: "target" }],
      [{ chain: "ETH", address: A, role: "vip" }],
      [{ chain: "ETH", address: A, role: "target" }, null],
    ]) {
      t.binance.returnsRaw(payload);
      expect((await t.manager.refresh("binance")).status).toBe("malformed");
    }
    expectUntouched(t);
  });

  it("malformed: a non-manual source may not assign hub or deny", async () => {
    const t = await seeded();
    for (const role of ["hub", "deny", "connector"] as const) {
      t.binance.returns([A, role], [B], [C]);
      expect((await t.manager.refresh("binance")).status).toBe("malformed");
    }
    expectUntouched(t);
  });
});

describe("the ban list (D65)", () => {
  /** the manual list with a hub, the wrapped native hub and a target; binance with two targets; the bans source as the runner sets it */
  async function banned() {
    const db = openTrackerDb(":memory:");
    migrate(db);
    const [manual, binance, bans] = [fakeSource("manual"), fakeSource("binance"), fakeSource("bans")];
    const warnings: string[] = [];
    const clock = { now: 1_000_000 };
    const manager = createWhitelistManager({
      db,
      config: {
        chain: "ETH", wrappedNative: WRAPPED, gracePeriodMs: 24 * HOUR, massRemovalThreshold: 0.3,
        sources: { manual: { enabled: true }, binance: { enabled: true }, bans: { enabled: true, massRemovalThreshold: 1, gracePeriodMs: 0, acceptsEmpty: true } },
      },
      sources: [manual.source, binance.source, bans.source],
      now: () => clock.now,
      log: { ...quiet, warn: (message: string) => warnings.push(message) },
    });
    manual.returns([A, "hub"], [WRAPPED, "hub"], [B]);
    binance.returns([C], [D]);
    await manager.refresh("manual");
    await manager.refresh("binance");
    const roles = () => Object.fromEntries([...manager.effective().tokens].map(([address, t]) => [address, t.role]));
    return { manager, manual, binance, bans, warnings, roles, clock };
  }

  it("denies a target, whoever lists it, and a manual one too", async () => {
    const t = await banned();
    t.bans.returns([C, "deny"], [B, "deny"]);
    expect((await t.manager.refresh("bans")).status).toBe("applied");
    expect(t.roles()).toEqual({ [A]: "hub", [WRAPPED]: "hub", [NATIVE_CURRENCY]: "hub", [D]: "target" });
    expect([...t.manager.effective().denied].sort()).toEqual([B, C]);
  });

  it("makes no hub and no connector: either refuses the list", async () => {
    const t = await banned();
    for (const role of ["hub", "connector"] as const) {
      t.bans.returns([C, role]);
      expect((await t.manager.refresh("bans")).status).toBe("malformed");
    }
    expect(t.roles()[C]).toBe("target");
  });

  it("never takes a hub, the wrapped native one included, and says so", async () => {
    const t = await banned();
    t.bans.returns([A, "deny"], [WRAPPED, "deny"], [C, "deny"]);
    await t.manager.refresh("bans");
    expect(t.roles()).toEqual({ [A]: "hub", [WRAPPED]: "hub", [NATIVE_CURRENCY]: "hub", [B]: "target", [D]: "target" });
    expect([...t.manager.effective().denied]).toEqual([C]);
    expect(t.warnings).toEqual([expect.stringContaining(`a hub cannot be banned, ignored for ${A}, ${WRAPPED}`)]);
  });

  it("leaves the manual list able to deny a hub", async () => {
    const t = await banned();
    t.bans.returns([A, "deny"]);
    await t.manager.refresh("bans");
    t.manual.returns([A, "hub"], [A, "deny"], [WRAPPED, "hub"], [B]);
    await t.manager.refresh("manual");
    expect(t.roles()[A]).toBeUndefined();
    expect(t.manager.effective().denied.has(A)).toBe(true);
  });

  it("lifts a ban at the next list without it, with no grace period", async () => {
    const t = await banned();
    t.bans.returns([C, "deny"], [D, "deny"]);
    await t.manager.refresh("bans");
    t.bans.returns([D, "deny"]);
    expect((await t.manager.refresh("bans")).status).toBe("applied");
    expect(t.roles()[C]).toBe("target");
    expect(t.roles()[D]).toBeUndefined();
  });

  it("lifts every ban with an empty list, and keeps them when the list cannot be read", async () => {
    const t = await banned();
    t.bans.returns([C, "deny"], [D, "deny"]);
    await t.manager.refresh("bans");
    t.bans.fails();
    expect((await t.manager.refresh("bans")).status).toBe("failed");
    expect([...t.manager.effective().denied].sort()).toEqual([C, D]);
    t.bans.returns();
    expect((await t.manager.refresh("bans")).status).toBe("applied");
    expect(t.manager.effective().denied.size).toBe(0);
    expect(t.roles()).toMatchObject({ [C]: "target", [D]: "target" });
  });

  it("still ignores another source's empty list", async () => {
    const t = await banned();
    t.binance.returns();
    expect((await t.manager.refresh("binance")).status).toBe("empty");
    expect(t.roles()).toMatchObject({ [C]: "target", [D]: "target" });
  });
});

describe("chain filter", () => {
  it("keeps this chain's entries from an all-networks payload and drops the rest silently", async () => {
    const t = setup();
    t.binance.returnsRaw([
      { chain: "ETH", address: A, role: "target" },
      { chain: "BSC", address: B, role: "target" },
      { chain: "BASE", address: "not-even-an-address", role: "target" }, // foreign AND junk: still ignored
      { chain: "ETH", address: C, role: "target" },
    ]);
    expect((await t.manager.refresh("binance")).status).toBe("applied");
    expect(t.roles()).toEqual({ [A]: "target", [C]: "target" });
  });
});

describe("mass-removal guard", () => {
  it("holds a refresh that would remove more than the threshold, then applies it when forced", async () => {
    const t = setup();
    t.binance.returns([A], [B], [C], [D], [E]);
    await t.manager.refresh("binance");

    t.binance.returns([A], [B], [C]); // removes 2 of 5 = 40% > 30%
    expect(await t.manager.refresh("binance")).toEqual({ status: "held", removing: 2, of: 5 });
    expect(listWhitelistRows(t.db, "ETH").every((row) => row.absentSince === null)).toBe(true);

    expect((await t.manager.refresh("binance", { force: true })).status).toBe("applied");
    expect(listWhitelistRows(t.db, "ETH").filter((row) => row.absentSince !== null)).toHaveLength(2);
  });

  it("lets a removal at or under the threshold through", async () => {
    const t = setup();
    t.binance.returns([A], [B], [C], [D], [E]);
    await t.manager.refresh("binance");
    t.binance.returns([A], [B], [C], [D]); // 1 of 5 = 20%
    expect((await t.manager.refresh("binance")).status).toBe("applied");
  });

  it("honours a per-source threshold", async () => {
    const t = setup({
      sources: { manual: { enabled: true, massRemovalThreshold: 1 }, binance: { enabled: true } },
    });
    t.manual.returns([A], [B]);
    await t.manager.refresh("manual");
    t.manual.returns([A]); // 50%, but the manual list is edited deliberately
    expect((await t.manager.refresh("manual")).status).toBe("applied");
  });
});

describe("removal and the grace period", () => {
  it("a token dropped by one source survives while another still lists it", async () => {
    const t = setup({ gracePeriodMs: 0 });
    t.manual.returns([A], [B]);
    t.binance.returns([A], [C], [D], [E]);
    await t.manager.refresh("manual");
    await t.manager.refresh("binance");

    t.binance.returns([C], [D], [E]);
    await t.manager.refresh("binance");
    expect(t.roles()[A]).toBe("target");
    expect(t.manager.effective().tokens.get(A)!.sources).toEqual(["manual"]);
  });

  it("disappearing and reappearing inside the period causes no demotion and no event", async () => {
    const t = setup();
    t.binance.returns([A], [B], [C], [D]);
    await t.manager.refresh("binance");
    t.changes.length = 0;

    t.binance.returns([A], [B], [C]);
    t.clock.now += HOUR;
    await t.manager.refresh("binance");
    expect(t.roles()[D]).toBe("target"); // absent, still whitelisted

    t.binance.returns([A], [B], [C], [D]);
    t.clock.now += HOUR;
    await t.manager.refresh("binance");
    expect(listWhitelistRows(t.db, "ETH").find((row) => row.address === D)!.absentSince).toBeNull();
    expect(t.changes).toEqual([]);
  });

  it("demotes once a good refresh still omits the token after the period", async () => {
    const t = setup();
    t.binance.returns([A], [B], [C], [D]);
    await t.manager.refresh("binance");
    t.changes.length = 0;

    t.binance.returns([A], [B], [C]);
    await t.manager.refresh("binance");
    t.clock.now += 25 * HOUR;
    await t.manager.refresh("binance");

    expect(t.roles()[D]).toBeUndefined();
    expect(t.changes).toHaveLength(1);
    expect(t.changes[0]!.removed.map((token) => token.address)).toEqual([D]);
  });

  it("a source OUTAGE longer than the period demotes nothing", async () => {
    const t = setup();
    t.binance.returns([A], [B], [C], [D]);
    await t.manager.refresh("binance");

    t.binance.fails();
    t.clock.now += 72 * HOUR;
    await t.manager.refresh("binance");
    expect(Object.keys(t.roles())).toHaveLength(4);

    t.binance.returns([A], [B], [C], [D]);
    await t.manager.refresh("binance");
    expect(Object.keys(t.roles())).toHaveLength(4);
  });
});

describe("whitelistChanged", () => {
  it("reports additions and role changes, and stays quiet on a no-op refresh", async () => {
    const t = setup();
    t.binance.returns([A], [B]);
    await t.manager.refresh("binance");
    expect(t.changes[0]!.added.map((token) => token.address).sort()).toEqual([A, B]);

    await t.manager.refresh("binance");
    expect(t.changes).toHaveLength(1);

    t.manual.returns([A, "hub"]);
    await t.manager.refresh("manual");
    expect(t.changes[1]!.roleChanged).toEqual([
      { token: expect.objectContaining({ address: A, role: "hub" }), previous: "target" },
    ]);
  });

  it("stops notifying after unsubscribe", async () => {
    const t = setup();
    const seen: WhitelistChange[] = [];
    const unsubscribe = t.manager.onChanged((change) => seen.push(change));
    unsubscribe();
    t.binance.returns([A]);
    await t.manager.refresh("binance");
    expect(seen).toEqual([]);
  });
});

/** A source that answers when the test says, as a CEX list may come back after the tracker has stopped. */
class HeldSource implements TokenSource {
  readonly refreshMs = 60_000;
  private settle?: { resolve: (entries: TokenEntry[]) => void; reject: (error: Error) => void };

  constructor(readonly id: string) {}

  fetch(): Promise<TokenEntry[]> {
    return new Promise((resolve, reject) => { this.settle = { resolve, reject }; });
  }

  answer(...addresses: Address[]): void {
    this.settle!.resolve(addresses.map((address): TokenEntry => ({ chain: "ETH", address, role: "target" })));
  }

  fail(): void {
    this.settle!.reject(new Error("source is down"));
  }
}

function stoppable() {
  const db = openTrackerDb(":memory:");
  migrate(db);
  const source = new HeldSource("binance");
  const logged: unknown[][] = [];
  const config: WhitelistConfig = { chain: "ETH", wrappedNative: WRAPPED, gracePeriodMs: 24 * HOUR, massRemovalThreshold: 0.3, sources: { binance: { enabled: true } } };
  const log = { info() {}, warn: (...args: unknown[]) => { logged.push(args); }, error: (...args: unknown[]) => { logged.push(args); } };
  const manager = createWhitelistManager({ db, config, sources: [source], log });
  return { db, source, logged, manager };
}

describe("stop", () => {
  it("leaves a refresh under way nothing to apply when its source answers later: the tracker has closed the database by then", async () => {
    const t = stoppable();
    t.manager.start();
    t.manager.stop();
    t.db.close();
    t.source.answer(A);
    await Bun.sleep(0);
    expect(t.logged).toEqual([]);
  });

  it("reports a refresh whose source fails after it as stopped, not failed, and logs nothing", async () => {
    const t = stoppable();
    const refreshed = t.manager.refresh("binance");
    t.manager.stop();
    t.db.close();
    t.source.fail();
    expect(await refreshed).toEqual({ status: "stopped" });
    expect(t.logged).toEqual([]);
  });
});

describe("the shipped ETH config", () => {
  it("loads through the real manual source: hubs, a target, and native ETH aliased from WETH", async () => {
    const db = openTrackerDb(":memory:");
    migrate(db);
    const config = defaultWhitelistConfig(ETHEREUM);
    const manager = createWhitelistManager({
      db,
      config,
      sources: [createManualSource({ filePath: manualTokenFile("ETH") })],
      log: quiet,
    });
    expect((await manager.refresh("manual")).status).toBe("applied");

    const { tokens } = manager.effective();
    const hubs = [...tokens.values()].filter((token) => token.role === "hub");
    expect(hubs.length).toBeGreaterThanOrEqual(2);
    expect(tokens.get(config.wrappedNative)?.role).toBe("hub");
    expect(tokens.get(NATIVE_CURRENCY)).toMatchObject({ role: "hub", aliasOf: config.wrappedNative });
    expect(hubs.some((token) => token.stablecoin)).toBe(true);
    expect(tokens.get(config.wrappedNative)!.stablecoin).toBeUndefined();
    expect(tokens.get(NATIVE_CURRENCY)!.stablecoin).toBeUndefined();
    // every key is what the DB and the log pipeline will compare against: lowercase
    expect([...tokens.keys()].every((address) => address === address.toLowerCase())).toBe(true);
  });

  it("exempts the manual source from the mass-removal guard", () => {
    expect(defaultWhitelistConfig(ETHEREUM).sources.manual).toEqual({
      enabled: true,
      massRemovalThreshold: 1,
    });
  });
});

describe("manual source", () => {
  const dir = mkdtempSync(join(tmpdir(), "manual-source-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, content: unknown) => {
    const path = join(dir, name);
    writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
    return path;
  };

  it("reads hubs, targets and the denylist, lowercasing checksummed addresses", async () => {
    const filePath = write("ok.json", {
      allow: [
        { address: "0x00000000000000000000000000000000000000AA", role: "hub", symbol: "HUB" },
        { address: B, role: "target" },
        "0x00000000000000000000000000000000000000CC", // bare address = target
      ],
      deny: ["0x00000000000000000000000000000000000000BB"],
    });
    expect(await createManualSource({ filePath }).fetch("ETH")).toEqual([
      { chain: "ETH", address: addr(0xaa), role: "hub", symbol: "HUB" },
      { chain: "ETH", address: B, role: "target" },
      { chain: "ETH", address: addr(0xcc), role: "target" },
      { chain: "ETH", address: addr(0xbb), role: "deny" },
    ]);
  });

  it("carries a stablecoin mark in meta, and throws on one that is not true or false", async () => {
    const filePath = write("stable.json", {
      allow: [{ address: A, role: "hub", stablecoin: true }, { address: B, role: "hub", stablecoin: false }],
      deny: [],
    });
    expect(await createManualSource({ filePath }).fetch("ETH")).toEqual([
      { chain: "ETH", address: A, role: "hub", meta: { stablecoin: true } },
      { chain: "ETH", address: B, role: "hub" },
    ]);
    const bad = write("stable-bad.json", { allow: [{ address: A, role: "hub", stablecoin: "yes" }], deny: [] });
    await expect(createManualSource({ filePath: bad }).fetch("ETH")).rejects.toThrow("stablecoin");
  });

  it("THROWS — never returns [] — on a missing file, bad JSON, a bad address or a bad role", async () => {
    const cases = [
      join(dir, "missing.json"),
      write("truncated.json", '{"allow": ['),
      write("no-deny.json", { allow: [] }),
      write("bad-address.json", { allow: [{ address: "0x123", role: "hub" }], deny: [] }),
      write("bad-role.json", { allow: [{ address: A, role: "connector" }], deny: [] }),
    ];
    for (const filePath of cases) {
      await expect(createManualSource({ filePath }).fetch("ETH")).rejects.toThrow();
    }
  });

  it("feeds the manager end to end, and a listing in both allow and deny is denied", async () => {
    const db = openTrackerDb(":memory:");
    migrate(db);
    const filePath = write("both.json", { allow: [{ address: A, role: "hub" }, { address: B, role: "target" }], deny: [A] });
    const manager = createWhitelistManager({
      db,
      config: {
        chain: "ETH",
        wrappedNative: WRAPPED,
        gracePeriodMs: 24 * HOUR,
        massRemovalThreshold: 0.3,
        sources: { manual: { enabled: true } },
      },
      sources: [createManualSource({ filePath })],
      log: quiet,
    });
    expect((await manager.refresh("manual")).status).toBe("applied");
    expect([...manager.effective().tokens.keys()]).toEqual([B]);
    expect(manager.effective().denied.has(A)).toBe(true);
  });
});
