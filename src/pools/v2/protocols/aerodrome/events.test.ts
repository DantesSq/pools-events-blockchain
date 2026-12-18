import { describe, expect, it } from "bun:test";
import { encodeAbiParameters, encodeEventTopics, getAddress, parseAbiItem, toHex, type Address } from "viem";
import { UNIV2_SYNC_EVENT } from "../univ2-abi";
import { decodeSync, type EventLog } from "../univ2-events";
import { AERODROME_POOL_CREATED_EVENT, AERODROME_SYNC_EVENT } from "./abi";
import { decodeAerodromePoolCreated } from "./events";

const address = (n: number): Address => toHex(n, { size: 20 });

function poolLog(stable: boolean, poolCount = 1n): EventLog {
  const args = { token0: getAddress(address(0xabcd)), token1: getAddress(address(0xbcde)), stable };
  return {
    topics: encodeEventTopics({ abi: [AERODROME_POOL_CREATED_EVENT], eventName: "PoolCreated", args }) as EventLog["topics"],
    data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [getAddress(address(0xcdef)), poolCount]),
  };
}

describe("Aerodrome PoolCreated decoder", () => {
  for (const stable of [false, true]) it(`reads stable ${stable} from its topic, with lowercase addresses and the count`, () => {
    expect(decodeAerodromePoolCreated(poolLog(stable, 30_120n)))
      .toEqual({ token0: address(0xabcd), token1: address(0xbcde), stable, pool: address(0xcdef), poolCount: 30_120n });
  });

  it("rejects a zero count and a log cut short", () => {
    expect(() => decodeAerodromePoolCreated(poolLog(false, 0n))).toThrow("Invalid PoolCreated fields");
    expect(() => decodeAerodromePoolCreated({ ...poolLog(false), data: "0x" })).toThrow();
  });

  it("needs every input named: the contract's unnamed count would leave the tokens unread", () => {
    const unnamed = parseAbiItem("event PoolCreated(address indexed token0, address indexed token1, bool indexed stable, address pool, uint256)");
    expect(() => decodeAerodromePoolCreated(poolLog(false), unnamed)).toThrow();
  });
});

describe("Aerodrome Sync", () => {
  const wide = (reserve0: bigint, reserve1: bigint): EventLog => ({
    topics: encodeEventTopics({ abi: [AERODROME_SYNC_EVENT], eventName: "Sync" }) as EventLog["topics"],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [reserve0, reserve1]),
  });

  it("is read by the shared decoder given its event, past uint112", () => {
    expect(decodeSync(wide(2n ** 200n, 7n), AERODROME_SYNC_EVENT)).toEqual({ reserve0: 2n ** 200n, reserve1: 7n });
  });

  it("is refused as Uniswap's Sync, and Uniswap's as it", () => {
    expect(() => decodeSync(wide(5n, 7n), UNIV2_SYNC_EVENT)).toThrow();
    const narrow = { ...wide(5n, 7n), topics: encodeEventTopics({ abi: [UNIV2_SYNC_EVENT], eventName: "Sync" }) as EventLog["topics"] };
    expect(() => decodeSync(narrow, AERODROME_SYNC_EVENT)).toThrow();
  });
});
