import { describe, expect, it } from "bun:test";
import { toHex, type Address } from "viem";
import { migrate } from "../../db/migrate";
import { openTrackerDb } from "../../db/open";
import { upsertPools } from "../../db/repositories/pools";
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

  it("reads the registry again once a pool was added", () => {
    const { db, pools } = registry();
    expect(ids(pools.byTokens([A, B, C]))).toEqual([AB.poolId]);
    upsertPools(db, [BC]);
    expect(ids(pools.byTokens([A, B, C]))).toEqual(ids([AB, BC]));
  });

  it("reads it again for another token set", () => {
    const { pools } = registry();
    expect(pools.byTokens([A, C])).toEqual([]);
    expect(ids(pools.byTokens([A, B]))).toEqual([AB.poolId]);
  });
});
