import { describe, expect, it } from "bun:test";
import { migrate } from "@/tracker/db/migrate";
import { openTrackerDb } from "@/tracker/db/open";
import { getCoverage, recordCoverage } from "@/tracker/db/repositories/coverage";
import { cutCoverageBelow, cutCoverageTail } from "../tainted-coverage";

/** Two discovery streams read to block 500, one of them with a hole it is still catching up through. */
function covered() {
  const db = openTrackerDb(":memory:");
  migrate(db);
  recordCoverage(db, "v2-factory", { from: 100n, to: 500n });
  recordCoverage(db, "v3-factory", { from: 200n, to: 300n });
  recordCoverage(db, "v3-factory", { from: 450n, to: 500n });
  return db;
}

describe("the coverage a hidden log may have spoiled", () => {
  it("ends one block below the log's block in every stream, and what lies wholly above it is forgotten", () => {
    const db = covered();
    expect(cutCoverageBelow(db, 400n)).toBe(2);
    expect(getCoverage(db, "v2-factory")).toEqual([{ from: 100n, to: 399n }]);
    expect(getCoverage(db, "v3-factory")).toEqual([{ from: 200n, to: 300n }]);
  });

  it("is cut inside a range that holds the block", () => {
    const db = covered();
    expect(cutCoverageBelow(db, 470n)).toBe(2);
    expect(getCoverage(db, "v2-factory")).toEqual([{ from: 100n, to: 469n }]);
    expect(getCoverage(db, "v3-factory")).toEqual([{ from: 200n, to: 300n }, { from: 450n, to: 469n }]);
  });

  it("stays as it is when discovery has not reached the block yet", () => {
    const db = covered();
    expect(cutCoverageBelow(db, 501n)).toBe(0);
    expect(getCoverage(db, "v2-factory")).toEqual([{ from: 100n, to: 500n }]);
  });
});

describe("the end of the coverage a quiet start reads again", () => {
  it("is the last blocks of the furthest stream, cut off every stream", () => {
    const db = covered();
    expect(cutCoverageTail(db, 100)).toBe(2);
    expect(getCoverage(db, "v2-factory")).toEqual([{ from: 100n, to: 400n }]);
    expect(getCoverage(db, "v3-factory")).toEqual([{ from: 200n, to: 300n }]);
  });

  it("is nothing on a database discovery never read into", () => {
    const db = openTrackerDb(":memory:");
    migrate(db);
    expect(cutCoverageTail(db, 100)).toBe(0);
  });
});
