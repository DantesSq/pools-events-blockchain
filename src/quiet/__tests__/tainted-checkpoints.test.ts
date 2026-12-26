import { describe, expect, it } from "bun:test";
import { migrate } from "@/tracker/db/migrate";
import { openTrackerDb } from "@/tracker/db/open";
import { listCheckpoints, writeCheckpoint } from "@/tracker/db/repositories/checkpoints";
import type { BlockRef } from "@/tracker/discovery/types";
import { stateStreamScopes } from "@/tracker/runner/state-families";
import { dropCheckpoints } from "../tainted-checkpoints";

const PAIR = "0x5f3efab95224dbb5490e8ddc8d2c1daad4c0db37";

function at(number: bigint): BlockRef {
  return { number, hash: `0x${number.toString(16).padStart(64, "0")}` };
}

describe("the checkpoints a quiet start does not trust", () => {
  it("are all removed, in every stream, so the run takes a new snapshot", () => {
    const db = openTrackerDb(":memory:");
    migrate(db);
    // CHZ's two streams, each with the three checkpoints the tracker keeps
    const scopes = stateStreamScopes("CHZ");
    expect(scopes.map(({ family }) => family)).toEqual(["v2", "v3"]);
    for (const scope of scopes) {
      for (const number of [100n, 120n, 140n]) {
        const states = new Map(scope.family === "v2" ? [[PAIR, JSON.stringify({ reserve0: "1", reserve1: "2", blockNumber: String(number) })] as const] : []);
        writeCheckpoint(db, { scope, cursor: at(number), states, statuses: new Map() });
      }
    }
    expect(dropCheckpoints(db)).toBe(6);
    for (const scope of scopes) expect(listCheckpoints(db, scope)).toEqual([]);
    expect(db.query<{ rows: number }, []>("SELECT count(*) AS rows FROM checkpoints").get()?.rows).toBe(0);
  });

  it("are none on a database that never ran", () => {
    const db = openTrackerDb(":memory:");
    migrate(db);
    expect(dropCheckpoints(db)).toBe(0);
  });
});
