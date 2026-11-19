import { describe, expect, it } from "bun:test";
import { encodeAbiParameters, encodeEventTopics, getAddress, keccak256, stringToHex, toHex, zeroAddress, type Address } from "viem";
import { UNIV2_PAIR_CREATED_EVENT, UNIV2_SYNC_EVENT } from "./univ2-abi";
import { decodePairCreated, decodeSync, type EventLog } from "./univ2-events";

const address = (n: number): Address => toHex(n, { size: 20 });

function pairLog(options: { token0?: Address; token1?: Address; pair?: Address; pairCount?: bigint } = {}): EventLog {
  const token0 = options.token0 ?? address(1);
  const token1 = options.token1 ?? address(2);
  return {
    topics: encodeEventTopics({ abi: [UNIV2_PAIR_CREATED_EVENT], eventName: "PairCreated", args: { token0, token1 } }) as EventLog["topics"],
    data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [options.pair ?? address(3), options.pairCount ?? 1n]),
  };
}

function syncLog(reserve0: bigint, reserve1: bigint): EventLog {
  return {
    topics: encodeEventTopics({ abi: [UNIV2_SYNC_EVENT], eventName: "Sync" }) as EventLog["topics"],
    data: encodeAbiParameters([{ type: "uint112" }, { type: "uint112" }], [reserve0, reserve1]),
  };
}

describe("PairCreated decoder", () => {
  it("normalizes ABI-decoded addresses containing checksum letters", () => {
    const log = pairLog({ token0: getAddress(address(0xabcd)), token1: getAddress(address(0xbcde)), pair: getAddress(address(0xcdef)) });
    expect(decodePairCreated(log)).toEqual({ token0: address(0xabcd), token1: address(0xbcde), pair: address(0xcdef), pairCount: 1n });
  });

  for (const [name, options] of [
    ["zero pair", { pair: zeroAddress }], ["zero token", { token0: zeroAddress }],
    ["equal tokens", { token1: address(1) }], ["unsorted tokens", { token0: address(3) }],
    ["zero count", { pairCount: 0n }],
  ] as const) it(`rejects ${name}`, () => {
    expect(() => decodePairCreated(pairLog(options))).toThrow("Invalid PairCreated fields");
  });

  const original = pairLog();
  const invalid: [string, Partial<EventLog>][] = [
    ["another event", { topics: [keccak256(stringToHex("another event")), ...original.topics.slice(1)] }],
    ["missing event selector", { topics: [] }],
    ["missing indexed token", { topics: original.topics.slice(0, 2) }],
    ["truncated data", { data: "0x" }],
  ];
  for (const [name, overrides] of invalid) it(`rejects ${name} through viem`, () => {
    expect(() => decodePairCreated({ ...original, ...overrides })).toThrow();
  });
});

describe("Sync decoder", () => {
  it("decodes both reserves, including the uint112 maximum", () => {
    const max = (1n << 112n) - 1n;
    expect(decodeSync(syncLog(5n, 7n))).toEqual({ reserve0: 5n, reserve1: 7n });
    expect(decodeSync(syncLog(max, 0n))).toEqual({ reserve0: max, reserve1: 0n });
  });

  it("rejects a Solidly Sync, whose uint256 widths hash to another topic", () => {
    const solidly = { ...syncLog(1n, 2n), topics: [keccak256(stringToHex("Sync(uint256,uint256)"))] };
    expect(() => decodeSync(solidly)).toThrow();
  });

  it("rejects truncated data", () => {
    expect(() => decodeSync({ ...syncLog(1n, 2n), data: "0x" })).toThrow();
  });
});
