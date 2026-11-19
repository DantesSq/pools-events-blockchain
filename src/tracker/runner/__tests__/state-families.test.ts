import { expect, it } from "bun:test";
import { stateFamilies } from "../state-families";

it("steps v4 and v3 by default where the chain registers them, and names those it does not", () => {
  const eth = stateFamilies("ETH", { v4: true, v3: true });
  expect(eth.v4.map(({ poolManager }) => poolManager.toLowerCase())).toEqual(["0x000000000004444c5dc75cb358380d2e3de08a90"]);
  expect(eth).toMatchObject({ v3: true, missing: [] });
  expect(stateFamilies("BSC", { v4: true, v3: true })).toEqual({ v4: [], v3: false, missing: ["v4", "v3"] });
});

it("leaves out an opted-out family without naming it missing", () => {
  expect(stateFamilies("ETH", { v4: false, v3: false })).toEqual({ v4: [], v3: false, missing: [] });
  expect(stateFamilies("BSC", { v4: false, v3: true })).toEqual({ v4: [], v3: false, missing: ["v3"] });
});
