import { describe, expect, it } from "bun:test";
import { ETHEREUM } from "@/chains/ethereum";
import type { RpcCapabilities } from "@/chains/types";
import { RpcError } from "../../providers/errors";
import { createRangeController } from "../range-controller";

const measured: RpcCapabilities = {
  ...ETHEREUM.rpcs.find(({ roles }) => roles.includes("logs"))!.measured,
  maxLogsRangeByAddress: 100,
  maxLogsRangeBySparseTopic: 80,
  maxLogsRangeByDenseTopic: 20,
};
const config = { initialRange: 5, minUsefulRange: 1, maxRange: 90 };
const remaining = { from: 100n, to: 999n };
const tooWide = () => new RpcError("block range too wide", { method: "eth_getLogs" });
const resultLimit = (hint: string) => new RpcError(`too many results ${hint}`, { method: "eth_getLogs" });

describe("range controller", () => {
  it("never re-probes an unstated block-span cap after successful pages", () => {
    const controller = createRangeController(config);
    const next = () => controller.next("a", "dense", "address", measured, remaining);
    controller.next("a", "sparse", "address", measured, remaining);
    controller.failed("a", "dense", "address", measured, next(), tooWide());
    for (let i = 0; i < 12; i++) {
      expect(next().to).toBe(144n);
      controller.succeeded("a", "dense", "address", measured, next());
    }
    expect(controller.next("a", "sparse", "address", measured, remaining).to).toBe(144n);
    expect(controller.next("a", "new-stream", "address", measured, remaining).to).toBe(144n);
    expect(controller.next("b", "dense", "address", measured, remaining).to).toBe(189n);
  });

  it("keeps result-density ranges and success streaks separate for address streams", () => {
    const controller = createRangeController(config);
    const next = (stream: string) => controller.next("a", stream, "address", measured, remaining);
    controller.failed("a", "dense", "address", measured, next("dense"), resultLimit(""));
    controller.failed("a", "sparse", "address", measured, next("sparse"), resultLimit(""));
    controller.succeeded("a", "dense", "address", measured, next("dense"));
    for (let i = 0; i < 3; i++) controller.succeeded("a", "sparse", "address", measured, next("sparse"));
    expect(next("dense").to).toBe(144n);
    expect(next("sparse").to).toBe(189n);
    controller.failed("a", "dense", "address", measured, next("dense"), resultLimit(""));
    expect(next("dense").to).toBe(121n);
    expect(next("sparse").to).toBe(189n);
  });

  it("halves only the timed-out stream and rethrows without lowering the ceiling", () => {
    const controller = createRangeController(config);
    const next = () => controller.next("a", "dense", "address", measured, remaining);
    const timeout = new RpcError("request timed out", { method: "eth_getLogs" });
    expect(() => controller.failed("a", "dense", "address", measured, next(), timeout)).toThrow(timeout);
    expect(next().to).toBe(144n);
    expect(controller.next("a", "sparse", "address", measured, remaining).to).toBe(189n);
    expect(controller.next("b", "dense", "address", measured, remaining).to).toBe(189n);
    for (let i = 0; i < 3; i++) controller.succeeded("a", "dense", "address", measured, next());
    expect(next().to).toBe(189n);
  });

  it("turns a one-block result limit into a distinct stuck-stream error", () => {
    const controller = createRangeController({ ...config, minUsefulRange: 10 });
    const error = resultLimit("");
    let caught: unknown;
    try {
      controller.failed("a", "dense", "address", measured, { from: 123n, to: 123n }, error);
    } catch (failure) {
      caught = failure;
    }
    expect(caught).toBeInstanceOf(RpcError);
    expect((caught as RpcError).kind).toBe("stuck-stream");
    expect((caught as RpcError).message).toContain("dense");
    expect((caught as RpcError).message).toContain("123");
    expect((caught as RpcError).cause).toBe(error);
  });

  it("starts at the measured cap within the chain ceiling and uses inclusive bounds", () => {
    const controller = createRangeController(config);
    expect(controller.next("a", "address-stream", "address", measured, remaining)).toEqual({ from: 100n, to: 189n });
    expect(controller.next("a", "dense-topic-stream", "dense-topic", measured, remaining)).toEqual({ from: 100n, to: 119n });
    expect(controller.next("a", "address-stream", "address", measured, { from: 998n, to: 999n })).toEqual({ from: 998n, to: 999n });
  });

  it("keeps endpoint and filter-shape state independent", () => {
    const controller = createRangeController(config);
    controller.failed("a", "address-stream", "address", measured, controller.next("a", "address-stream", "address", measured, remaining), tooWide());
    expect(controller.next("a", "address-stream", "address", measured, remaining).to).toBe(144n);
    expect(controller.next("b", "address-stream", "address", measured, remaining).to).toBe(189n);
    expect(controller.next("a", "sparse-topic-stream", "sparse-topic", measured, remaining).to).toBe(179n);
  });

  it("doubles after three full successes and never exceeds the measured cap", () => {
    const controller = createRangeController(config);
    const next = () => controller.next("a", "dense-topic-stream", "dense-topic", measured, remaining);
    controller.failed("a", "dense-topic-stream", "dense-topic", measured, next(), resultLimit(""));
    for (let i = 0; i < 2; i++) controller.succeeded("a", "dense-topic-stream", "dense-topic", measured, next());
    expect(next().to).toBe(109n);
    controller.succeeded("a", "dense-topic-stream", "dense-topic", measured, next());
    expect(next().to).toBe(119n);
    for (let i = 0; i < 3; i++) controller.succeeded("a", "dense-topic-stream", "dense-topic", measured, next());
    expect(next().to).toBe(119n);
  });

  it("does not count clipped pages toward growth and caps growth at the chain limit", () => {
    const controller = createRangeController(config);
    const next = () => controller.next("a", "address-stream", "address", measured, remaining);
    controller.failed("a", "address-stream", "address", measured, next(), resultLimit(""));
    for (let i = 0; i < 3; i++) controller.succeeded("a", "address-stream", "address", measured, { from: 100n, to: 101n });
    expect(next().to).toBe(144n);
    for (let i = 0; i < 6; i++) controller.succeeded("a", "address-stream", "address", measured, next());
    expect(next().to).toBe(189n);
  });

  it("resets the success streak on failure", () => {
    const controller = createRangeController(config);
    const next = () => controller.next("a", "dense-topic-stream", "dense-topic", measured, remaining);
    controller.failed("a", "dense-topic-stream", "dense-topic", measured, next(), resultLimit(""));
    for (let i = 0; i < 2; i++) controller.succeeded("a", "dense-topic-stream", "dense-topic", measured, next());
    controller.failed("a", "dense-topic-stream", "dense-topic", measured, next(), resultLimit(""));
    controller.succeeded("a", "dense-topic-stream", "dense-topic", measured, next());
    expect(next().to).toBe(104n);
  });

  it("remembers a provider's explicit range ceiling", () => {
    const controller = createRangeController(config);
    const next = () => controller.next("a", "address-stream", "address", measured, remaining);
    controller.failed("a", "address-stream", "address", measured, next(), new RpcError("up to a 10 block range", { method: "eth_getLogs" }));
    for (let i = 0; i < 6; i++) controller.succeeded("a", "address-stream", "address", measured, next());
    expect(next().to).toBe(109n);
  });

  it("uses a shorter suggested prefix without making it a permanent ceiling", () => {
    const controller = createRangeController(config);
    const next = () => controller.next("a", "address-stream", "address", measured, remaining);
    controller.failed("a", "address-stream", "address", measured, next(), resultLimit("[0x64, 0x6d]"));
    expect(next()).toEqual({ from: 100n, to: 109n });
    for (let i = 0; i < 3; i++) controller.succeeded("a", "address-stream", "address", measured, next());
    expect(next().to).toBe(119n);
  });

  it("halves the failed span when hints are invalid or do not shrink it", () => {
    const errors = [
      resultLimit("[0x65, 0x6d]"),
      resultLimit("[0x64, 0x63]"),
      resultLimit("[0x64, 0xff]"),
      resultLimit("malformed"),
      new RpcError("up to a 0 block range", { method: "eth_getLogs" }),
      new RpcError("up to a 100 block range", { method: "eth_getLogs" }),
    ];
    for (const error of errors) {
      const controller = createRangeController(config);
      controller.failed("a", "address-stream", "address", measured, { from: 100n, to: 108n }, error);
      expect(controller.next("a", "address-stream", "address", measured, remaining).to).toBe(103n);
    }
  });

  it("shrinks below minUsefulRange to one and surfaces single-block range exhaustion", () => {
    const controller = createRangeController({ ...config, minUsefulRange: 3 });
    const error = tooWide();
    controller.failed("a", "address-stream", "address", measured, { from: 100n, to: 103n }, error);
    expect(controller.next("a", "address-stream", "address", measured, remaining).to).toBe(101n);
    controller.failed("a", "address-stream", "address", measured, { from: 100n, to: 101n }, error);
    expect(controller.next("a", "address-stream", "address", measured, remaining).to).toBe(100n);
    const exhausted = (() => {
      try { controller.failed("a", "address-stream", "address", measured, { from: 100n, to: 100n }, error); }
      catch (thrown) { return thrown as RpcError; }
    })();
    // `unsupported` makes the pool try another endpoint instead of stopping the stream.
    expect([exhausted?.kind, exhausted?.cause]).toEqual(["unsupported", error]);
  });

  it("does not learn an endpoint ceiling from a clipped tail page with no stated cap", () => {
    const controller = createRangeController(config);
    controller.next("a", "tail", "address", measured, remaining);
    controller.failed("a", "tail", "address", measured, { from: 100n, to: 106n }, tooWide());
    expect(controller.next("a", "tail", "address", measured, remaining).to).toBe(102n);
    expect(controller.next("a", "other", "address", measured, remaining).to).toBe(189n);
  });

  it("still learns a STATED cap from a clipped page", () => {
    const controller = createRangeController(config);
    controller.next("a", "tail", "address", measured, remaining);
    controller.failed("a", "tail", "address", measured, { from: 100n, to: 119n }, new RpcError("up to a 10 block range", { method: "eth_getLogs" }));
    expect(controller.next("a", "other", "address", measured, remaining).to).toBe(109n);
  });

  it("rethrows unrelated failures and resets the success streak", () => {
    const controller = createRangeController(config);
    const next = () => controller.next("a", "dense-topic-stream", "dense-topic", measured, remaining);
    controller.failed("a", "dense-topic-stream", "dense-topic", measured, next(), resultLimit(""));
    for (let i = 0; i < 2; i++) controller.succeeded("a", "dense-topic-stream", "dense-topic", measured, next());
    const error = new RpcError("missing block", { method: "eth_getLogs" });
    expect(() => controller.failed("a", "dense-topic-stream", "dense-topic", measured, next(), error)).toThrow(error);
    controller.succeeded("a", "dense-topic-stream", "dense-topic", measured, next());
    expect(next().to).toBe(109n);
  });

  it("rejects invalid limits, unusable capabilities, and invalid intervals", () => {
    for (const limits of [{ minUsefulRange: 0, maxRange: 10 }, { minUsefulRange: 5, maxRange: 4 }, { minUsefulRange: 1, maxRange: Infinity }]) {
      expect(() => createRangeController({ ...config, ...limits })).toThrow();
    }
    const controller = createRangeController(config);
    expect(() => controller.next("a", "address-stream", "address", { ...measured, maxLogsRangeByAddress: 0 }, remaining)).toThrow();
    expect(() => controller.next("a", "address-stream", "address", measured, { from: -1n, to: 1n })).toThrow();
    expect(() => controller.next("a", "address-stream", "address", measured, { from: 2n, to: 1n })).toThrow();
  });
});
