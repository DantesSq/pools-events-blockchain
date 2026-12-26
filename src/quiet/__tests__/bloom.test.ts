import { describe, expect, it } from "bun:test";
import { bytesToHex, type Hex } from "viem";
import { bloomBitsOf, bloomBytes, bloomHolds } from "../bloom";

/**
 * KUB block 38,196,655 (0x8e961aa8…0142), read from rpc.kubchain.io on 2026-12-26: its header's
 * `logsBloom` and what `eth_getLogs` by its hash returned (10 logs of 6 contracts, among them one
 * Uniswap v3 `Swap` of the USDT/KKUB pool). The function is checked against the chain, not
 * against a bloom built by itself.
 */
const KUB_38196655_BLOOM: Hex = "0x0400008000000000010080000000000000001000004000000000200100000000000800000000000000040000400000020000000000042000000000008020000000000041000000080000000800001000000000000000010000000001000000000000000002000000000000000000080400400000000000000000001000084000c000420800040000020000002400002400004000000001000000000000000010120000000000000000000000000000000004000800000004000000001000000400000802000000000020040000001000000000040200000000002000000020000010002000000000000000000000000000000040000000000000000010000000";

const V3_SWAP: Hex = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
const V3_MINT: Hex = "0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde";
const V3_BURN: Hex = "0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c";
const V3_POOL_CREATED: Hex = "0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118";
const ERC20_TRANSFER: Hex = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const LOGGED_ADDRESSES: Hex[] = [
  "0x7b7c3ef4dd11b2c994e5d93468f1e9586713bf0b", // the USDT/KKUB pool
  "0x21cdc3706b8c7b1836df0e533dd884069521350b", // USDT
  "0x67ebd850304c70d983b2d1b93ea79c7cd6c3f6b5", // KKUB
  "0x83497168c64480db8c0ff9e1eae049a1d75882bc",
  "0x992ae9fb32fdf910762b9a8629536392bd41e8d7",
  "0x443502b3f7c0934576f49cda084f78640f56a80f",
];

function holds(item: Hex): boolean {
  return bloomHolds(bloomBytes(KUB_38196655_BLOOM), bloomBitsOf(item));
}

describe("a real block's bloom", () => {
  it("holds every address that logged in the block and the topics of its logs", () => {
    for (const address of LOGGED_ADDRESSES) expect(holds(address)).toBe(true);
    expect(holds(V3_SWAP)).toBe(true);
    expect(holds(ERC20_TRANSFER)).toBe(true);
    // indexed arguments are topics too
    expect(holds("0x0000000000000000000000006a37687f06780ee8b1b8634b7f7c053ccc58672a")).toBe(true);
    expect(holds("0x4dd670c659728331eb93c02ec6f02e070b66a6de18cfd65a20a3ca597aa9199d")).toBe(true);
  });

  it("holds none of the events the block did not emit, nor a pool and a factory that did not log", () => {
    expect(holds(V3_MINT)).toBe(false);
    expect(holds(V3_BURN)).toBe(false);
    expect(holds(V3_POOL_CREATED)).toBe(false);
    expect(holds("0x8d56d2fba2b43ce8ddc0863bd4eb3959b5799924")).toBe(false);
    expect(holds("0xd679d310008a2595b8d3deb83bb93eb23f9b0942")).toBe(false);
  });
});

describe("bloom bits", () => {
  it("are three per item, and an empty bloom holds nothing", () => {
    const bits = bloomBitsOf(V3_SWAP);
    expect(bits).toHaveLength(3);
    for (const [byte, mask] of bits) {
      expect(byte).toBeGreaterThanOrEqual(0);
      expect(byte).toBeLessThan(256);
      expect([1, 2, 4, 8, 16, 32, 64, 128]).toContain(mask);
    }
    expect(bloomHolds(new Uint8Array(256), bits)).toBe(false);
    expect(bloomHolds(new Uint8Array(256).fill(0xff), bits)).toBe(true);
  });

  it("need all three: a bloom with two of an item's bits does not hold it", () => {
    const bits = bloomBitsOf(V3_SWAP);
    const bloom = new Uint8Array(256);
    for (const [byte, mask] of bits.slice(0, 2)) bloom[byte]! |= mask;
    expect(bloomHolds(bloom, bits)).toBe(false);
    bloom[bits[2]![0]]! |= bits[2]![1];
    expect(bloomHolds(bloom, bits)).toBe(true);
  });

  it("refuse a bloom that is not 256 bytes, as a header cut short would be", () => {
    expect(() => bloomHolds(bloomBytes(bytesToHex(new Uint8Array(255))), bloomBitsOf(V3_SWAP))).toThrow("256 bytes");
  });
});
