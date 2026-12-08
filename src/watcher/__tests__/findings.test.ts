import { describe, expect, it } from "bun:test";
import type { WireHead } from "@/redis/contract";
import { formatDuration } from "../duration";
import { discoveryFindings, streamFinding } from "../findings";

const HOLD = 120_000;
const NOW = 1_800_000_000_000;
const record = (publishedAt: number, blockTime: number | null = Math.floor(publishedAt / 1000) - 12): WireHead =>
  ({ v: 1, epoch: 1, stream: "v2", block: 500, hash: "0x01", blockTime, publishedAt, pools: 3 });

describe("a stream's finding", () => {
  it("is none while the stream publishes recent blocks", () => {
    expect(streamFinding("v2", record(NOW - 20_000), NOW, HOLD, NOW - 600_000)).toBeUndefined();
  });

  it("counts silence from the last record seen, once it has lasted the hold", () => {
    expect(streamFinding("v2", record(NOW - HOLD + 1, null), NOW, HOLD, 0)).toBeUndefined();
    expect(streamFinding("v2", record(NOW - HOLD - 5_000), NOW, HOLD, 0))
      .toEqual({ subject: "v2", detail: "nothing published for 2m 05s, last block 500", since: NOW - HOLD - 5_000 });
  });

  it("counts silence from the watcher's start for a stream never seen", () => {
    expect(streamFinding("v3", undefined, NOW, HOLD, NOW - HOLD + 1)).toBeUndefined();
    expect(streamFinding("v3", undefined, NOW, HOLD, NOW - HOLD)).toEqual({ subject: "v3", detail: "nothing published for 2m 00s", since: NOW - HOLD });
  });

  it("tells a block that stays the newest while its head is rewritten", () => {
    const blockTime = Math.floor((NOW - 150_000) / 1000);
    expect(streamFinding("v2", record(NOW - 10_000, blockTime), NOW, HOLD, 0))
      .toEqual({ subject: "v2", detail: "block 500 is 2m 30s old, no newer one", since: blockTime * 1000 });
  });

  it("does not judge a block whose time the node did not say", () => {
    expect(streamFinding("v2", record(NOW - 10_000, null), NOW, HOLD, 0)).toBeUndefined();
  });
});

describe("discovery's findings", () => {
  const coverage = [{ deployment: "v2:uniswap", coveredTo: 958 }, { deployment: "v3:uniswap", coveredTo: 957 }];

  it("tell only deployments further behind the head than allowed", () => {
    expect(discoveryFindings(coverage, 1000, 42)).toEqual([
      { subject: "discovery v3:uniswap", detail: "covered to block 957, 43 blocks behind the head" },
    ]);
  });
});

describe("durations", () => {
  it("read as seconds, minutes or hours", () => {
    expect([45_000, 125_000, 3_780_000, -5].map(formatDuration)).toEqual(["45s", "2m 05s", "1h 03m", "0s"]);
  });
});
