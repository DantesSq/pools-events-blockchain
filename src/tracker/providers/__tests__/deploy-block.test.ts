import { describe, expect, it } from "bun:test";
import { findDeployBlock } from "../deploy-block";

const deployedAt = (block: bigint) => {
  const asked: bigint[] = [];
  return { asked, hasCodeAt: async (b: bigint) => (asked.push(b), b >= block) };
};

describe("findDeployBlock", () => {
  it("finds the first block with code", async () => {
    for (const block of [0n, 1n, 10_000_835n, 25_999_999n, 26_000_000n]) {
      expect(await findDeployBlock(deployedAt(block).hasCodeAt, 26_000_000n)).toBe(block);
    }
  });

  it("is logarithmic — ~25 reads for the whole of mainnet, not a scan", async () => {
    const probe = deployedAt(10_000_835n);
    await findDeployBlock(probe.hasCodeAt, 26_000_000n);
    expect(probe.asked.length).toBeLessThanOrEqual(27);
  });

  it("throws when there is no code at head, rather than inventing a block", async () => {
    await expect(findDeployBlock(async () => false, 100n)).rejects.toThrow("no code at head");
  });

  it("propagates a transport error instead of reading it as 'no code yet'", async () => {
    const pruned = async (block: bigint) => {
      if (block < 50n) throw new Error("missing trie node");
      return true;
    };
    await expect(findDeployBlock(pruned, 100n)).rejects.toThrow("missing trie node");
  });
});
