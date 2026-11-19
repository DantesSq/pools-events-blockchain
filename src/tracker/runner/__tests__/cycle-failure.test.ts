import { expect, it } from "bun:test";
import { RpcError, type RpcErrorKind } from "../../providers/errors";
import { retriesNextCycle } from "../cycle-failure";

const failed = (knownKind: RpcErrorKind) => new RpcError("failed", { method: "eth_getLogs", knownKind });

it("tries a cycle again after endpoint trouble", () => {
  for (const kind of ["rate-limited", "timeout", "behind-head", "transient", "head-moved", "journal-mismatch", "invalid-response"] as const) {
    expect(retriesNextCycle(failed(kind))).toBe(true);
  }
  expect(retriesNextCycle(new RpcError("ETH: every head endpoint failed. Last: HTTP 429: Too Many Requests", { method: "pool", httpStatus: 429 }))).toBe(true);
});

it("stops on what no later cycle can cure", () => {
  for (const kind of ["stuck-stream", "invalid-request", "execution"] as const) expect(retriesNextCycle(failed(kind))).toBe(false);
});

it("stops on an error that is not about an endpoint", () => {
  expect(retriesNextCycle(new Error("uniswap: census count 3 differs from pinned factory count 4"))).toBe(false);
  expect(retriesNextCycle(new Error("Discovery coverage needs review after a reorg beyond its confirmation horizon"))).toBe(false);
  expect(retriesNextCycle("failed")).toBe(false);
});
