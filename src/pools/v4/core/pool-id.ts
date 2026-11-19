import { encodeAbiParameters, keccak256 } from "viem";
import type { V4PoolKey } from "./types";

/**
 * `PoolId = keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks))` — v4-core's
 * `PoolIdLibrary.toId`, which hashes the PoolKey struct's 5 × 32 bytes in memory.
 *
 * `abi.encode`, NOT `encodePacked`: every field is padded to a full word, and `int24 tickSpacing`
 * is SIGN-extended. The v2 CREATE2 salt in this repo is the packed kind — reaching for that here
 * yields a perfectly well-formed bytes32 that names no pool.
 *
 * The key is hashed AS GIVEN. No sorting, no aliasing: `currency0` stays address(0) for a native
 * pool, because that is what the PoolManager hashed. A caller that "helpfully" substitutes the
 * wrapped token gets the id of a different pool.
 *
 * The PoolKey is not stored on-chain — it exists only in the `Initialize` log — so this function
 * is how every discovered key is VERIFIED against the id it arrived with (subgraph row id, or
 * `topics[1]`). A mismatch means the source is wrong about the key; the row is rejected.
 */
export function deriveV4PoolId(key: V4PoolKey): `0x${string}` {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "address" },
        { type: "uint24" },
        { type: "int24" },
        { type: "address" },
      ],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]
    )
  );
}
