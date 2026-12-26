import { expect, it } from "bun:test";
import { stateFamilies, stateStreamScopes } from "../state-families";

it("steps v4, v3 and algebra by default where the chain registers them, and names those it does not", () => {
  const eth = stateFamilies("ETH", { v4: true, v3: true, algebra: true });
  expect(eth.v4.map(({ poolManager }) => poolManager.toLowerCase())).toEqual(["0x000000000004444c5dc75cb358380d2e3de08a90"]);
  expect(eth).toMatchObject({ v3: true, algebra: false, missing: ["algebra"] });
  expect(stateFamilies("ARBITRUM", { v4: true, v3: true, algebra: true })).toMatchObject({ v3: true, algebra: true, missing: [] });
  expect(stateFamilies("BSC", { v4: true, v3: true, algebra: true })).toMatchObject({ v3: true, algebra: false, missing: ["algebra"] });
  expect(stateFamilies("XRP", { v4: true, v3: true, algebra: true })).toEqual({ v2: false, v4: [], v3: false, algebra: false, missing: ["v2", "v4", "v3", "algebra"] });
});

it("leaves out an opted-out family without naming it missing", () => {
  expect(stateFamilies("ETH", { v4: false, v3: false, algebra: false })).toEqual({ v2: true, v4: [], v3: false, algebra: false, missing: [] });
  expect(stateFamilies("XRP", { v4: false, v3: true, algebra: false })).toEqual({ v2: false, v4: [], v3: false, algebra: false, missing: ["v2", "v3"] });
  expect(stateStreamScopes("BSC").map((s) => s.family)).toEqual(["v2", "v3", "v4"]);
  expect(stateStreamScopes("ARBITRUM").map((s) => s.family)).toEqual(["v2", "v3", "algebra", "v4"]);
  expect(stateStreamScopes("POLYGON").map((s) => s.family)).toEqual(["v2", "v3", "algebra", "v4"]);
  expect(stateStreamScopes("ETH").map((s) => s.family)).toEqual(["v2", "v3", "v4"]);
});

it("steps no v2 on a chain that registers no v2 DEX, and names it missing though it has no opt-out", () => {
  // MANTLE registers two v3 DEXs and nothing else (D96)
  expect(stateFamilies("MANTLE", { v4: true, v3: true, algebra: true })).toEqual({ v2: false, v4: [], v3: true, algebra: false, missing: ["v2", "v4", "algebra"] });
  expect(stateFamilies("MANTLE", { v4: false, v3: true, algebra: false }).missing).toEqual(["v2"]);
  expect(stateStreamScopes("MANTLE").map((s) => s.family)).toEqual(["v3"]);
});
