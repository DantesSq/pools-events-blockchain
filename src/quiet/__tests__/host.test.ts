import { describe, expect, it } from "bun:test";
import { parseQuietArgs, quietUsage } from "../args";
import { MAX_QUIET_INTERVAL_MS, QUIET_CHAINS, QUIET_RETRY_MS, checkQuietChain, quietChain, unauditedBlocksAtMost } from "../chains";
import { QuietHost } from "../host";
import { quietWaitMs, type QuietRunResult } from "../run-chain";

const BUDGETS = ["--max-requests=100", "--max-seconds=60"];
const STOPPED: QuietRunResult = { code: 2, stopReason: "time-budget", bloomMiss: false, failure: { message: "Runner stopped: time-budget", kind: "execution" } };
const FAILED: QuietRunResult = { code: 2, stopReason: undefined, bloomMiss: false, failure: { message: "No v3 checkpoint could be read" } };
const BLOOM_MISS: QuietRunResult = { code: 2, stopReason: undefined, bloomMiss: true, failure: { message: "Block 7 holds a log that its bloom did not show" } };

const HOST_STOPPED: QuietRunResult = { code: 2, stopReason: "host", bloomMiss: false, failure: undefined };
const UNTIL_STOPPED = "runs until the host stops it";

function stoppedByHost(ending: AbortSignal): Promise<QuietRunResult> {
  return new Promise((resolve) => {
    if (ending.aborted) { resolve(HOST_STOPPED); return; }
    ending.addEventListener("abort", () => resolve(HOST_STOPPED), { once: true });
  });
}

/** A host whose chains' runs are scripted: each call takes the chain's next result, and the last one again when the script is over. */
function scripted(script: Record<string, (QuietRunResult | typeof UNTIL_STOPPED)[]>, flags = BUDGETS, restartBaseMs = 1) {
  const runs: string[][] = [];
  const errors: string[] = [];
  const host = new QuietHost({
    chains: Object.keys(script), flags, restartBaseMs,
    log: { error: (line: string) => { errors.push(line); } },
    runChain: async (args, ending) => {
      runs.push(args);
      const left = script[args[0]!]!;
      const next = left.length > 1 ? left.shift()! : left[0]!;
      return next === UNTIL_STOPPED ? stoppedByHost(ending) : next;
    },
  });
  return { host, runs, errors };
}

describe("the quiet chains", () => {
  it("are CHZ, MANTLE and KUB, each read every five of its blocks", () => {
    expect(Object.keys(QUIET_CHAINS)).toEqual(["CHZ", "MANTLE", "KUB"]);
    for (const chain of Object.keys(QUIET_CHAINS)) {
      const { config, quiet } = quietChain(chain);
      expect(quiet.pollIntervalMs / config.blockTimeMs).toBe(5);
      // the audit's one range read: about ten minutes of blocks, which every logs endpoint serves
      const audited = quiet.auditEvery * quiet.pollIntervalMs / config.blockTimeMs;
      expect(quiet.auditEvery * quiet.pollIntervalMs).toBe(600_000);
      for (const { roles, measured } of config.rpcs) if (roles.includes("logs")) expect(measured.maxLogsRangeByDenseTopic).toBeGreaterThanOrEqual(audited);
    }
  });

  it("refuse a chain that is not listed, one with head sockets, and an interval a head record would not outlive", () => {
    expect(() => quietChain("ETH")).toThrow("not a quiet chain");
    const { config, quiet } = quietChain("KUB");
    expect(() => checkQuietChain({ ...config, headSockets: [] }, quiet)).toThrow("head sockets");
    expect(() => checkQuietChain(config, { ...quiet, pollIntervalMs: MAX_QUIET_INTERVAL_MS + 1 })).toThrow("is read every");
    expect(() => checkQuietChain(config, { ...quiet, pollIntervalMs: config.blockTimeMs - 1 })).toThrow("is read every");
    expect(() => checkQuietChain({ ...config, reorgDepth: 10 }, quiet)).toThrow("reorg window");
    expect(MAX_QUIET_INTERVAL_MS).toBe(20_000);
  });

  it("can stop with at most the audit's list and one more wait of blocks unconfirmed, which a start reads again", () => {
    expect(Object.keys(QUIET_CHAINS).map((chain) => unauditedBlocksAtMost(quietChain(chain).config, quietChain(chain).quiet))).toEqual([1_200, 1_300, 1_200]);
  });
});

describe("the wait between two reads", () => {
  it("is what is left of the interval after a good read, and nothing when the read took longer", () => {
    expect(quietWaitMs({ pollIntervalMs: 15_000 }, 0, 1_000, 1_400)).toBe(14_600);
    expect(quietWaitMs({ pollIntervalMs: 15_000 }, 0, 1_000, 20_000)).toBe(0);
  });

  it("is short after a failed read and doubles up to the interval", () => {
    expect([1, 2, 3, 4, 5].map((failedInARow) => quietWaitMs({ pollIntervalMs: 15_000 }, failedInARow, 0, 0))).toEqual([QUIET_RETRY_MS, 4_000, 8_000, 15_000, 15_000]);
  });
});

describe("the host's arguments", () => {
  it("take the chains first and hand every flag to each chain", () => {
    expect(parseQuietArgs(["CHZ", "MANTLE", "KUB", "--publish", ...BUDGETS])).toEqual({ chains: ["CHZ", "MANTLE", "KUB"], flags: ["--publish", ...BUDGETS] });
  });

  it("refuse no chain, a chain twice, a chain after a flag, a chain read every block and a flag the runner does not know", () => {
    expect(() => parseQuietArgs(BUDGETS)).toThrow(quietUsage);
    expect(() => parseQuietArgs(["KUB", "KUB", ...BUDGETS])).toThrow(quietUsage);
    expect(() => parseQuietArgs(["KUB", ...BUDGETS, "CHZ"])).toThrow(quietUsage);
    expect(() => parseQuietArgs(["ETH", ...BUDGETS])).toThrow("not a quiet chain");
    expect(() => parseQuietArgs(["KUB", "--every-block", ...BUDGETS])).toThrow(quietUsage);
    expect(() => parseQuietArgs(["KUB"])).toThrow(quietUsage);
  });
});

describe("the host", () => {
  it("runs every chain with the flags and ends when each run has stopped on its budget", async () => {
    const { host, runs } = scripted({ CHZ: [STOPPED], KUB: [STOPPED] });
    expect(await host.run()).toBe(2);
    expect(runs).toEqual([["CHZ", ...BUDGETS], ["KUB", ...BUDGETS]]);
  });

  it("starts a chain that failed again while the others go on, and ends them all when its budget runs out", async () => {
    const { host, runs, errors } = scripted({ CHZ: [FAILED, FAILED, STOPPED], KUB: [UNTIL_STOPPED] });
    expect(await host.run()).toBe(2);
    expect(runs.map(([chain]) => chain)).toEqual(["CHZ", "KUB", "CHZ", "CHZ"]);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain("CHZ stopped on a failure (1 in a row)");
    expect(errors[1]).toContain("(2 in a row)");
  });

  it("does not start a chain waiting for its restart once another's budget has ended the host", async () => {
    const { host, runs } = scripted({ KUB: [FAILED], CHZ: [STOPPED] }, BUDGETS, 3_600_000);
    expect(await host.run()).toBe(2);
    expect(runs.map(([chain]) => chain)).toEqual(["KUB", "CHZ"]);
  });

  it("leaves a chain down whose blooms hid a log", async () => {
    const { host, runs, errors } = scripted({ MANTLE: [BLOOM_MISS], KUB: [STOPPED] });
    expect(await host.run()).toBe(2);
    expect(runs.map(([chain]) => chain)).toEqual(["MANTLE", "KUB"]);
    expect(errors).toEqual(["[quiet] ALERT MANTLE stays down: Block 7 holds a log that its bloom did not show"]);
  });

  it("does not start a failed --once run again", async () => {
    const { host, runs } = scripted({ KUB: [FAILED] }, ["--once", ...BUDGETS]);
    expect(await host.run()).toBe(2);
    expect(runs).toHaveLength(1);
  });

  it("starts nothing again after a signal, and answers with the signal's exit code", async () => {
    const { host, runs } = scripted({ CHZ: [{ ...STOPPED, code: 143, stopReason: "SIGTERM" }], KUB: [FAILED] });
    host.stop();
    expect(await host.run()).toBe(143);
    expect(runs.map(([chain]) => chain)).toEqual(["CHZ", "KUB"]);
  });

  it("takes a run that throws as a failed run", async () => {
    const calls: string[] = [];
    const host = new QuietHost({
      chains: ["KUB"], flags: BUDGETS, restartBaseMs: 1, log: { error: () => {} },
      runChain: async ([chain]) => {
        calls.push(chain!);
        if (calls.length === 1) throw new Error("report could not be written");
        return STOPPED;
      },
    });
    expect(await host.run()).toBe(2);
    expect(calls).toEqual(["KUB", "KUB"]);
  });
});
