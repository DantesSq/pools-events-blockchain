import { hexToBytes, keccak256, type Hex } from "viem";

const BLOOM_BYTES = 256;

/** The three bits one address or topic sets in a block's bloom, each as the byte it is in and its mask. */
export type BloomBits = readonly (readonly [byte: number, mask: number])[];

/**
 * Where `item`, a log's emitting address or one of its topics, is marked in a header's `logsBloom`:
 * 2,048 bits, three per item, each the low 11 bits of a byte pair of the item's keccak, counted
 * from the END of the bloom. viem has no bloom test (2.56).
 */
export function bloomBitsOf(item: Hex): BloomBits {
  const hash = keccak256(item, "bytes");
  return [0, 2, 4].map((at) => {
    const bit = ((hash[at]! << 8) | hash[at + 1]!) & 2047;
    return [BLOOM_BYTES - 1 - (bit >> 3), 1 << (bit & 7)] as const;
  });
}

/** False is certain: no log of the block has the item. True may be a coincidence of bits. */
export function bloomHolds(bloom: Uint8Array, bits: BloomBits): boolean {
  if (bloom.length !== BLOOM_BYTES) throw new Error(`A logs bloom is ${BLOOM_BYTES} bytes, not ${bloom.length}`);
  return bits.every(([byte, mask]) => (bloom[byte]! & mask) !== 0);
}

export function bloomBytes(logsBloom: Hex): Uint8Array {
  return hexToBytes(logsBloom);
}
