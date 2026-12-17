import { describe, expect, it, spyOn } from "bun:test";
import { toHex, type Address } from "viem";
import { migrate } from "../../db/migrate";
import { openTrackerDb } from "../../db/open";
import { upsertPools } from "../../db/repositories/pools";
import type { RegistryRecord } from "../../discovery/types";
import { v4Pool } from "../../v4/__tests__/fixtures/registry";
import { RegistryPools } from "../registry-pools";

const token = (n: number): Address => toHex(0xd0 + n, { size: 20 });
const [A, B, C, UNLISTED] = [token(1), token(2), token(3), token(4)];
const AB = v4Pool(A, B);
const BC = v4Pool(B, C);
const ids = (pools: readonly { poolId: string }[]) => pools.map(({ poolId }) => poolId).sort();

function registry() {
  const db = openTrackerDb(":memory:");
  migrate(db);
  upsertPools(db, [AB]);
  return { db, pools: new RegistryPools(db, { chain: "ETH", family: "v4" }) };
}

describe("registry pools between whitelisted tokens", () => {
  it("keeps its answer while no pool was added and the tokens are the same, in any order, case or form", () => {
    const { db, pools } = registry();
    expect(ids(pools.byTokens([A, B, C]))).toEqual([AB.poolId]);
    // a change the runner never makes: only the stored answer still holds AB
    db.query("UPDATE pools SET token1 = ?").run(UNLISTED);
    expect(ids(pools.byTokens([C, B.toUpperCase().replace("0X", "0x") as Address, A]))).toEqual([AB.poolId]);
    expect(ids(pools.byTokens(new Map([[A, 1], [B, 1], [C, 1]]).keys()))).toEqual([AB.poolId]);
  });

  it("reads only the added rows once a pool was added", () => {
    const { db, pools } = registry();
    expect(ids(pools.byTokens([A, B, C]))).toEqual([AB.poolId]);
    // a change the runner never makes: a second read of AB's row would lose it
    db.query("UPDATE pools SET token1 = ?").run(UNLISTED);
    upsertPools(db, [BC]);
    expect(ids(pools.byTokens([A, B, C]))).toEqual(ids([AB, BC]));
    upsertPools(db, [v4Pool(A, C)]);
    expect(ids(pools.byTokens([A, B, C]))).toEqual(ids([AB, BC, v4Pool(A, C)]));
  });

  it("leaves out added pools of another token, family or chain", () => {
    const { db, pools } = registry();
    pools.byTokens([A, B, C]);
    upsertPools(db, [v4Pool(A, UNLISTED), { ...v4Pool(A, C), family: "v3" }, { ...v4Pool(A, C), chain: "BASE" }]);
    expect(ids(pools.byTokens([A, B, C]))).toEqual([AB.poolId]);
  });

  it("finds a pool added before its token was listed", () => {
    const { db, pools } = registry();
    expect(ids(pools.byTokens([A, B]))).toEqual([AB.poolId]);
    upsertPools(db, [BC]);
    expect(ids(pools.byTokens([A, B]))).toEqual([AB.poolId]);
    expect(ids(pools.byTokens([A, B, C]))).toEqual(ids([AB, BC]));
  });

  it("looks the added rows up by rowid instead of walking the family", () => {
    const { db, pools } = registry();
    pools.byTokens([A, B, C]);
    upsertPools(db, [BC]);
    const query = spyOn(db, "query");
    pools.byTokens([A, B, C]);
    const sent = query.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes("token0"));
    query.mockRestore();
    expect(sent).toHaveLength(1);
    const plan = db.query<{ detail: string }, [number, string, string, string, string]>(`EXPLAIN QUERY PLAN ${sent[0]}`).all(1, "ETH", "v4", "[]", "[]");
    expect(plan.map(({ detail }) => detail).join()).toContain("INTEGER PRIMARY KEY (rowid>?)");
  });

  it("reads it again for another token set", () => {
    const { pools } = registry();
    expect(pools.byTokens([A, C])).toEqual([]);
    expect(ids(pools.byTokens([A, B]))).toEqual([AB.poolId]);
  });
});

describe("with the pools held at the tip", () => {
  function withTip(held: RegistryRecord[]) {
    const { db } = registry();
    const tip = { pools: (family: RegistryRecord["family"]) => held.filter((record) => record.family === family) };
    return new RegistryPools(db, { chain: "ETH", family: "v4" }, tip);
  }

  it("adds those of its family between the tokens, once, as the registry would give them", () => {
    const pools = withTip([BC, AB, v4Pool(A, UNLISTED), { ...v4Pool(A, C), family: "v3" }]);
    expect(ids(pools.byTokens([A, B, C]))).toEqual(ids([AB, BC]));
    expect(pools.byTokens([B, C])).toEqual([{ poolId: BC.poolId, sourceAddress: BC.sourceAddress, protocol: BC.protocol,
      token0: BC.token0, token1: BC.token1, tickSpacing: BC.tickSpacing, hooks: BC.hooks, fee: BC.fee }]);
  });

  it("gives a held pool once after discovery has committed it", () => {
    const { db } = registry();
    const pools = new RegistryPools(db, { chain: "ETH", family: "v4" }, { pools: () => [BC] });
    expect(ids(pools.byTokens([A, B, C]))).toEqual(ids([AB, BC]));
    upsertPools(db, [BC]);
    expect(ids(pools.byTokens([A, B, C]))).toEqual(ids([AB, BC]));
  });

  it("answers again once the tip holds another pool or lets one go", () => {
    const held: RegistryRecord[] = [];
    const pools = withTip(held);
    expect(ids(pools.byTokens([A, B, C]))).toEqual([AB.poolId]);
    held.push(BC);
    expect(ids(pools.byTokens([A, B, C]))).toEqual(ids([AB, BC]));
    held.pop();
    expect(ids(pools.byTokens([A, B, C]))).toEqual([AB.poolId]);
  });
});
