import { expect, it } from "bun:test";
import { parseRunnerArgs } from "../args";

it("parses both modes and requires bounded execution", () => {
  expect(parseRunnerArgs(["ETH", "--discovery-only", "--once", "--max-requests=100", "--max-seconds=60"]))
    .toEqual({ chain: "ETH", discoveryOnly: true, once: true, migrate: false, cexTargets: false, binanceTargets: false, bridgeTargets: false, connectors: false, bans: false, v4: false, v3: false, algebra: false, publish: false, maxRequests: 100, maxSeconds: 60 });
  expect(parseRunnerArgs(["ETH", "--max-requests=100", "--max-seconds=60"]))
    .toEqual({ chain: "ETH", discoveryOnly: false, once: false, migrate: false, cexTargets: false, binanceTargets: false, bridgeTargets: false, connectors: false, bans: false, v4: true, v3: true, algebra: true, publish: false, maxRequests: 100, maxSeconds: 60 });
  expect(parseRunnerArgs(["ETH", "--discovery-only", "--migrate", "--max-requests=100", "--max-seconds=60"]).migrate).toBe(true);
  for (const args of [[], ["ETH"], ["ETH", "--discovery-only"],
    ["ETH", "--discovery-only", "--max-requests=0", "--max-seconds=60"],
    ["ETH", "--discovery-only", "--max-requests=5", "--max-seconds=1", "--max-requests=6"],
    ["ETH", "--discovery-only", "--discovery-only", "--max-requests=5", "--max-seconds=1"]]) {
    expect(() => parseRunnerArgs(args)).toThrow();
  }
});

it("refuses a time budget longer than a timer can wait", () => {
  expect(parseRunnerArgs(["ETH", "--max-requests=100", "--max-seconds=2147483"]).maxSeconds).toBe(2_147_483);
  expect(() => parseRunnerArgs(["ETH", "--max-requests=100", "--max-seconds=2147484"])).toThrow("at most 2147483");
});

it("tracks v4 unless opted out, and opts out only in the full mode", () => {
  expect(parseRunnerArgs(["ETH", "--no-v4", "--max-requests=100", "--max-seconds=60"])).toMatchObject({ v4: false, v3: true });
  expect(() => parseRunnerArgs(["ETH", "--discovery-only", "--no-v4", "--max-requests=100", "--max-seconds=60"])).toThrow("usage");
  expect(() => parseRunnerArgs(["ETH", "--v4", "--max-requests=100", "--max-seconds=60"])).toThrow("usage");
});

it("tracks v3 unless opted out, and opts out only in the full mode", () => {
  expect(parseRunnerArgs(["ETH", "--no-v3", "--max-requests=100", "--max-seconds=60"])).toMatchObject({ v4: true, v3: false, algebra: true });
  expect(() => parseRunnerArgs(["ETH", "--discovery-only", "--no-v3", "--max-requests=100", "--max-seconds=60"])).toThrow("usage");
  expect(() => parseRunnerArgs(["ETH", "--v3", "--max-requests=100", "--max-seconds=60"])).toThrow("usage");
});

it("tracks algebra unless opted out, and opts out only in the full mode", () => {
  expect(parseRunnerArgs(["ARBITRUM", "--no-algebra", "--max-requests=100", "--max-seconds=60"])).toMatchObject({ v4: true, v3: true, algebra: false });
  expect(() => parseRunnerArgs(["ARBITRUM", "--discovery-only", "--no-algebra", "--max-requests=100", "--max-seconds=60"])).toThrow("usage");
  expect(() => parseRunnerArgs(["ARBITRUM", "--algebra", "--max-requests=100", "--max-seconds=60"])).toThrow("usage");
});

it("takes CEX targets only in the full mode, and not together with Binance's", () => {
  expect(parseRunnerArgs(["ETH", "--cex-targets", "--max-requests=100", "--max-seconds=60"])).toMatchObject({ cexTargets: true, binanceTargets: false });
  expect(() => parseRunnerArgs(["ETH", "--discovery-only", "--cex-targets", "--max-requests=100", "--max-seconds=60"])).toThrow("usage");
  expect(() => parseRunnerArgs(["ETH", "--cex-targets", "--binance-targets", "--max-requests=100", "--max-seconds=60"])).toThrow("usage");
});

it("takes bridge targets with or without another list, and only in the full mode", () => {
  for (const other of [[], ["--cex-targets"], ["--binance-targets"]]) {
    expect(parseRunnerArgs(["ETH", ...other, "--bridge-targets", "--max-requests=100", "--max-seconds=60"]))
      .toMatchObject({ bridgeTargets: true, cexTargets: other.includes("--cex-targets"), binanceTargets: other.includes("--binance-targets") });
  }
  expect(() => parseRunnerArgs(["ETH", "--discovery-only", "--bridge-targets", "--max-requests=100", "--max-seconds=60"])).toThrow("usage");
});

it("adds connectors only when asked to, and only in the full mode", () => {
  expect(parseRunnerArgs(["ETH", "--cex-targets", "--connectors", "--max-requests=100", "--max-seconds=60"]).connectors).toBe(true);
  expect(() => parseRunnerArgs(["ETH", "--discovery-only", "--connectors", "--max-requests=100", "--max-seconds=60"])).toThrow("usage");
});

it("reads the ban list only when asked to, and only in the full mode", () => {
  expect(parseRunnerArgs(["ETH", "--bans", "--max-requests=100", "--max-seconds=60"]).bans).toBe(true);
  expect(() => parseRunnerArgs(["ETH", "--discovery-only", "--bans", "--max-requests=100", "--max-seconds=60"])).toThrow("usage");
});

it("publishes only when asked to, and only in the full mode", () => {
  expect(parseRunnerArgs(["ETH", "--publish", "--max-requests=100", "--max-seconds=60"]).publish).toBe(true);
  expect(() => parseRunnerArgs(["ETH", "--discovery-only", "--publish", "--max-requests=100", "--max-seconds=60"])).toThrow("usage");
});

it("takes Binance targets only in the full mode", () => {
  expect(parseRunnerArgs(["ETH", "--binance-targets", "--max-requests=100", "--max-seconds=60"]).binanceTargets).toBe(true);
  expect(() => parseRunnerArgs(["ETH", "--discovery-only", "--binance-targets", "--max-requests=100", "--max-seconds=60"])).toThrow("usage");
});
