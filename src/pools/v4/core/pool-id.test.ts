import { describe, expect, it } from "bun:test";
import { decodeEventLog, keccak256, parseAbi } from "viem";
import { DYNAMIC_FEE_FLAG, NATIVE_CURRENCY, POOL_MANAGER_EVENTS } from "./abi";
import { classifyHooks, hookFlags, isDynamicFee } from "./hooks";
import { deriveV4PoolId } from "./pool-id";
import type { V4PoolKey } from "./types";
import fixture from "./__fixtures__/initialize-logs.ETH.json";

/**
 * The expected values are NOT computed here and not copied from documentation: each vector is a
 * raw `Initialize` log from Ethereum's PoolManager (recorded by
 * `src/tools/record-v4-initialize-fixture.ts`), and `topics[1]` is the id the PoolManager itself
 * derived on-chain from the key in the same log.
 */

const initialize = parseAbi(POOL_MANAGER_EVENTS).filter((e) => e.name === "Initialize");

const vectors = fixture.logs.map((log) => {
  const { args } = decodeEventLog({
    abi: initialize,
    data: log.data as `0x${string}`,
    topics: log.topics as [`0x${string}`, ...`0x${string}`[]],
  });
  const key: V4PoolKey = {
    currency0: args.currency0,
    currency1: args.currency1,
    fee: args.fee,
    tickSpacing: args.tickSpacing,
    hooks: args.hooks,
  };
  return { kind: log.kind, key, expectedId: log.topics[1] as `0x${string}`, decodedId: args.id };
});
const vector = (kind: string) => vectors.find((v) => v.kind === kind)!;

describe("deriveV4PoolId — against the PoolManager's own ids", () => {
  it("has a vector for every pool kind", () => {
    expect(vectors.map((v) => v.kind).sort()).toEqual(["dynamic", "erc20", "hooked", "native"]);
  });

  for (const v of vectors) {
    it(`${v.kind}: keccak256(abi.encode(key)) equals topics[1]`, () => {
      expect(v.decodedId).toBe(v.expectedId);
      expect(deriveV4PoolId(v.key)).toBe(v.expectedId);
    });
  }

  it("the vectors really are what their labels claim", () => {
    expect(vector("native").key.currency0).toBe(NATIVE_CURRENCY);
    expect(vector("native").key.hooks).toBe(NATIVE_CURRENCY);
    expect(vector("erc20").key.currency0).not.toBe(NATIVE_CURRENCY);
    expect(vector("hooked").key.hooks).not.toBe(NATIVE_CURRENCY);
    expect(vector("hooked").key.fee).not.toBe(DYNAMIC_FEE_FLAG);
    expect(vector("dynamic").key.fee).toBe(DYNAMIC_FEE_FLAG);
    // a dynamic fee REQUIRES a hook — the PoolManager refuses to initialize one without
    expect(vector("dynamic").key.hooks).not.toBe(NATIVE_CURRENCY);
  });

  it("is sensitive to every field — each one is part of the identity", () => {
    const { key, expectedId } = vector("erc20");
    const variants: V4PoolKey[] = [
      { ...key, fee: key.fee + 1 },
      { ...key, tickSpacing: key.tickSpacing + 1 },
      { ...key, hooks: "0x0000000000000000000000000000000000000001" },
      { ...key, currency0: key.currency1, currency1: key.currency0 }, // hashed AS GIVEN, never re-sorted
    ];
    for (const variant of variants) expect(deriveV4PoolId(variant)).not.toBe(expectedId);
  });

  it("sign-extends a negative int24 to a full word, as abi.encode does", () => {
    const { key } = vector("erc20");
    // not initializable on-chain, but the ENCODING must still be abi.encode's: the five words
    // built by hand here, with int24(-1) as 32 bytes of 0xff
    const word = (hex: string) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
    const encoded = `0x${word(key.currency0)}${word(key.currency1)}${word(key.fee.toString(16))}${"ff".repeat(32)}${word(key.hooks)}`;
    expect(deriveV4PoolId({ ...key, tickSpacing: -1 })).toBe(keccak256(encoded as `0x${string}`));
  });
});

describe("hook classification — on the same real pools", () => {
  const classOf = (kind: string) => {
    const { key } = vector(kind);
    return classifyHooks(hookFlags(key.hooks), isDynamicFee(key.fee));
  };

  it("hookless pools are class 0", () => {
    expect(classOf("native")).toBe(0);
    expect(classOf("erc20")).toBe(0);
  });

  it("the dynamic-fee pool is class 2 or 3, never quotable", () => {
    expect(classOf("dynamic")).toBeGreaterThanOrEqual(2);
  });

  it("the hooked pool's class follows from its address bits alone", () => {
    const flags = hookFlags(vector("hooked").key.hooks);
    expect(flags).toBeGreaterThan(0);
    expect(classOf("hooked")).toBe(classifyHooks(flags, false));
  });
});
