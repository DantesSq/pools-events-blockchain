import { describe, expect, it } from "bun:test";
import { BaseError, BlockNotFoundError, RpcRequestError, TimeoutError, keccak256, stringToHex } from "viem";
import { toRpcError } from "../endpoint-client";
import { RpcError } from "../errors";

const getLogs = (message: string, extra: { code?: number; httpStatus?: number } = {}) =>
  new RpcError(message, { method: "eth_getLogs", ...extra });
const call = (message: string, extra: { code?: number; httpStatus?: number } = {}) =>
  new RpcError(message, { method: "eth_call", ...extra });

/** Verbatim from the 2026-09-19/20 probe runs against the endpoints in `chains/ethereum.ts`. */
describe("RpcError — real provider responses", () => {
  it("mevblocker: result cap, with the span it says would work", () => {
    const e = getLogs(
      "query returned more than 10000 results. Try with this block range [0x18CEDA9, 0x18CF12B].",
      { code: -32005 }
    );
    expect(e.kind).toBe("too-many-results");
    expect(e.providerSuggestedSpan).toEqual({ from: 0x18ceda9n, to: 0x18cf12bn });
  });

  it("blastapi: stated 10-block cap", () => {
    const e = getLogs(
      "You can make eth_getLogs requests with up to a 10 block range. Based on your parameters, this block range should work: [0x18cf12d, 0x18cf136]",
      { code: -32600 }
    );
    expect(e.kind).toBe("range-too-wide");
    expect(e.providerStatedMaxRange).toBe(10);
  });

  it("1rpc: stated 50-block cap", () => {
    const e = getLogs("eth_getLogs is limited to 0 - 50 blocks range", { code: -32602 });
    expect(e.kind).toBe("range-too-wide");
    expect(e.providerStatedMaxRange).toBe(50);
  });

  it("drpc: routing failures are transient even for getLogs", () => {
    const message = "Can't route your request to suitable provider, if you specified certain providers revise the list";
    expect(getLogs(message, { code: 12 }).kind).toBe("transient");
    expect(call(message, { code: 12 }).kind).toBe("transient");
  });

  it("flashbots: 'block range extends beyond current head' is LAG, not a range cap", () => {
    expect(getLogs("block range extends beyond current head block", { code: -32602 }).kind).toBe("behind-head");
  });

  it("publicnode: pruning, worded as a token upsell under -32602", () => {
    const message = "Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode";
    expect(call(message, { code: -32602 }).kind).toBe("no-archive");
    expect(getLogs(message, { code: -32602 }).kind).toBe("no-archive");
  });

  it("1rpc and geth: pruned state", () => {
    expect(call("historical state d67e4d45 is not available", { code: -32000 }).kind).toBe("no-archive");
    expect(call("missing trie node 3f2a (path ) state 0x1b is not available", { code: -32000 }).kind).toBe("no-archive");
  });

  it("blockmachine and blockreq: blocks older than the free window (2026-12-16)", () => {
    const blockmachine = "keyless requests are served for the most recent 10000 blocks only; block 26633012 is older than that; use an API key for older blocks";
    const blockreq = "public endpoint only serves recent blocks (last 1024). Register at blockreq.com for historical / archive access.";
    expect(getLogs(blockmachine, { code: -32002 }).kind).toBe("no-archive");
    expect(getLogs(blockreq, { code: -32601 }).kind).toBe("no-archive");
  });

  it("publicnode: topic-only filters refused", () => {
    expect(getLogs("Please specify an address in your request", { code: -32701 }).kind).toBe("unsupported");
  });

  it("1rpc: 410 Gone for getLogs by blockHash; a bare 403 — refusals, not flakiness", () => {
    expect(getLogs("HTTP 410: Gone", { httpStatus: 410 }).kind).toBe("unsupported");
    expect(call("HTTP 403: Forbidden", { httpStatus: 403 }).kind).toBe("unsupported");
  });

  it("publicnode through viem: the 403's BODY still says it is an archive refusal", () => {
    const message = "Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode";
    expect(call(message, { httpStatus: 403, code: -32602 }).kind).toBe("no-archive");
  });

  it("meowrpc: HTTP 429", () => {
    expect(call("HTTP 429: Too Many Requests", { httpStatus: 429 }).kind).toBe("rate-limited");
  });

  it("indexer lag reported as a missing block", () => {
    expect(getLogs("missing block: 26014579, latest: 25983535").kind).toBe("behind-head");
  });
});

describe("RpcError — generic shapes", () => {
  it("maps viem BlockNotFoundError to behind-head through an action wrapper", () => {
    const missing = new BlockNotFoundError({ blockHash: keccak256(stringToHex("missing")) });
    const wrapped = new BaseError("getBlock failed", { cause: missing });
    const error = toRpcError(wrapped);
    expect(error.kind).toBe("behind-head");
    expect(error.cause).toBe(wrapped);
  });

  it("a revert is the ANSWER, not an endpoint failure", () => {
    expect(call("execution reverted: UniswapV2: K", { code: 3 }).kind).toBe("execution");
    expect(call("execution reverted").kind).toBe("execution");
  });

  it("-32005 alone decides nothing: the same code is a result cap or a rate limit by message", () => {
    expect(getLogs("query returned more than 10000 results", { code: -32005 }).kind).toBe("too-many-results");
    expect(getLogs("daily request limit reached", { code: -32005 }).kind).toBe("rate-limited");
  });

  it("an unknown method is unsupported", () => {
    expect(call("the method eth_foo does not exist/is not available", { code: -32601 }).kind).toBe("unsupported");
  });

  it("everything unrecognised is transient — retry elsewhere", () => {
    for (const message of ["fetch failed", "HTTP 502: Bad Gateway", "HTTP 200: <html>"]) {
      expect(call(message).kind).toBe("transient");
    }
  });

  it("classifies response-too-large variants as result limits", () => {
    for (const message of [
      "response too large", "response-too-large", "response is too big", "response size exceeded",
      "response-size limit exceeded", "result set too large", "payload too large", "more than 10,000 results",
    ]) {
      expect(getLogs(message).kind).toBe("too-many-results");
    }
  });

  it("distinguishes timeouts from other transient failures", () => {
    for (const message of ["The operation timed out.", "request timeout", "deadline exceeded"]) {
      expect(getLogs(message).kind).toBe("timeout");
    }
    expect(getLogs("Gateway Timeout", { httpStatus: 504 }).kind).toBe("timeout");
    expect(getLogs("Request Timeout", { httpStatus: 408 }).kind).toBe("timeout");
  });

  it("recognizes viem's timeout through an action error wrapper", () => {
    const timeout = new TimeoutError({ url: "https://rpc.invalid", body: {} });
    const wrapped = new BaseError("Action failed", { cause: timeout });
    const error = toRpcError(wrapped, "eth_getLogs");
    expect(error.kind).toBe("timeout");
    expect(error.cause).toBe(wrapped);
  });

  it("classifies an error object without a message by its code, not by crashing", () => {
    const refusal = (code: number) => toRpcError(new RpcRequestError({ url: "https://rpc.invalid", body: {}, error: { code } as { code: number; message: string } }), "eth_getLogs");
    expect(refusal(-32000)).toMatchObject({ name: "RpcError", kind: "transient", code: -32000 });
    expect(refusal(-32601).kind).toBe("unsupported");
  });

  it("keeps the provider's code, status and message for logs", () => {
    const e = call("HTTP 503: upstream", { httpStatus: 503, code: undefined });
    expect(e).toBeInstanceOf(Error);
    expect([e.message, e.httpStatus, e.name]).toEqual(["HTTP 503: upstream", 503, "RpcError"]);
  });
});
