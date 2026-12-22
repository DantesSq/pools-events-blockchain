import { describe, expect, it } from "bun:test";
import { encodeAbiParameters, encodeEventTopics, getAddress, toHex, type Address } from "viem";
import { AERODROME_POOL_CREATED_EVENT } from "../aerodrome/abi";
import type { EventLog } from "../univ2-events";
import { RAMSES_V2_PAIR_CREATED_EVENT } from "./abi";
import { decodeRamsesPairCreated } from "./events";

const address = (n: number): Address => toHex(n, { size: 20 });

function pairLog(stable: boolean, pairCount = 1n): EventLog {
  return {
    topics: encodeEventTopics({
      abi: [RAMSES_V2_PAIR_CREATED_EVENT],
      eventName: "PairCreated",
      args: { token0: getAddress(address(0xabcd)), token1: getAddress(address(0xbcde)) },
    }) as EventLog["topics"],
    data: encodeAbiParameters(
      [{ type: "bool" }, { type: "address" }, { type: "uint256" }],
      [stable, getAddress(address(0xcdef)), pairCount],
    ),
  };
}

describe("Ramses V2 PairCreated decoder", () => {
  for (const stable of [false, true]) {
    it(`decodes non-indexed stable=${stable} from data, with lowercase addresses and count`, () => {
      expect(decodeRamsesPairCreated(pairLog(stable, 313n))).toEqual({
        token0: address(0xabcd), token1: address(0xbcde), stable, pool: address(0xcdef), pairCount: 313n,
      });
    });
  }

  it("rejects Aerodrome's indexed-stable PoolCreated, zero count, and truncated data", () => {
    const aerodromeLog: EventLog = {
      topics: encodeEventTopics({
        abi: [AERODROME_POOL_CREATED_EVENT],
        eventName: "PoolCreated",
        args: { token0: getAddress(address(0xabcd)), token1: getAddress(address(0xbcde)), stable: true },
      }) as EventLog["topics"],
      data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [getAddress(address(0xcdef)), 1n]),
    };
    expect(() => decodeRamsesPairCreated(aerodromeLog)).toThrow();
    expect(() => decodeRamsesPairCreated(pairLog(false, 0n))).toThrow("Invalid Ramses PairCreated fields");
    expect(() => decodeRamsesPairCreated({ ...pairLog(false), data: "0x" })).toThrow();
  });
});
