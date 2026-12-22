import { encodePacked, getAddress, getCreate2Address, keccak256, type Address } from "viem";
import type { V2Deployment } from "../core/types";

/**
 * The two CREATE2 derivations v2 uses, and the trap that separates them from v3.
 *
 * ⚠️ **encodePacked, NOT encode.** v3's salt is `keccak256(abi.encode(token0, token1, fee))`, where
 * each address is left-padded to a full 32-byte word. v2's is
 * `keccak256(abi.encodePacked(token0, token1))` — the raw 20-byte words concatenated, 40 bytes
 * total. Reaching for `deriveV3PoolAddress` here, or for viem's `encodeAbiParameters`, produces a
 * completely different salt and therefore a perfectly well-formed address with no contract at it.
 * Reads return empty, writes revert with nothing useful, and it presents as "the pair is broken".
 *
 * Both functions sort the tokens first. That is not cosmetic: the factory sorts before deploying, so
 * deriving in the caller's order yields a different, non-existent address.
 */

/** token0 < token1 by address, exactly as `UniswapV2Factory.createPair` sorts them. */
function sort(tokenA: Address, tokenB: Address): [Address, Address] {
  return tokenA.toLowerCase() < tokenB.toLowerCase()
    ? [getAddress(tokenA), getAddress(tokenB)]
    : [getAddress(tokenB), getAddress(tokenA)];
}

/**
 * UniV2-family: `keccak256(abi.encodePacked(token0, token1))`, deployed from the factory.
 *
 * There is no `deployer` split here as there is in v3 — every UniV2 fork in this registry deploys
 * pairs from its own factory, and the conformance round-trip is what proves it rather than a comment.
 */
export function deriveV2PairAddress(
  deployment: V2Deployment,
  tokenA: Address,
  tokenB: Address
): Address {
  const [token0, token1] = sort(tokenA, tokenB);
  return getCreate2Address({
    from: deployment.factory,
    salt: keccak256(encodePacked(["address", "address"], [token0, token1])),
    bytecodeHash: deployment.initCodeHash,
  });
}

/**
 * Solidly-family: `keccak256(abi.encodePacked(token0, token1, stable))`.
 *
 * The trailing bool is ONE byte, and it is the entire difference between two real pools with two
 * real, different prices. Omitting it always lands on the volatile pool — never on nothing — so the
 * mistake survives every liveness check and only shows up as a quote that does not match the router.
 *
 * The `initCodeHash` for these forks is not a protocol constant. Aerodrome's factory deploys pools
 * with `Clones.cloneDeterministic`, so the created code is an ERC-1167 minimal proxy and its hash
 * depends on the implementation address — see `solidlyCloneInitCodeHash`.
 */
export function deriveSolidlyPoolAddressWithHash(
  factory: Address,
  initCodeHash: `0x${string}`,
  tokenA: Address,
  tokenB: Address,
  stable: boolean
): Address {
  const [token0, token1] = sort(tokenA, tokenB);
  return getCreate2Address({
    from: factory,
    salt: keccak256(encodePacked(["address", "address", "bool"], [token0, token1, stable])),
    bytecodeHash: initCodeHash,
  });
}

export function deriveSolidlyPoolAddress(
  deployment: V2Deployment,
  tokenA: Address,
  tokenB: Address,
  stable: boolean
): Address {
  return deriveSolidlyPoolAddressWithHash(deployment.factory, deployment.initCodeHash, tokenA, tokenB, stable);
}

/**
 * The ERC-1167 minimal-proxy creation-code hash for a given implementation.
 *
 * This exists so a Solidly deployment's `initCodeHash` is AUDITABLE rather than a magic constant:
 * given `factory.implementation()`, this function reproduces the hash, and the conformance suite
 * checks that it still matches what the deployment claims. If a factory upgrade ever swaps the
 * implementation, every derived address changes and this check is what notices.
 *
 * The bytecode is the canonical ERC-1167 runtime-returning stub with the implementation address
 * spliced into the middle.
 */
export function solidlyCloneInitCodeHash(implementation: Address): `0x${string}` {
  return keccak256(
    ("0x3d602d80600a3d3981f3363d3d373d3d3d363d73" +
      implementation.slice(2).toLowerCase() +
      "5af43d82803e903d91602b57fd5bf3") as `0x${string}`
  );
}
