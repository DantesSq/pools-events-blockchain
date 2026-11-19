import { encodeAbiParameters, getAddress, getCreate2Address, keccak256, type Address } from "viem";
import type { V3Deployment } from "../core/types";

/**
 * The CREATE2 derivation every v3 fork shares — only the deploying contract differs.
 *
 * salt = keccak256(abi.encode(token0, token1, fee)), with the tokens in ASCENDING ADDRESS ORDER.
 * That sort is not cosmetic: the factory sorts before deploying, so deriving with the caller's order
 * produces a different salt and therefore a different, non-existent address.
 *
 * `deployment.deployer ?? deployment.factory` is the whole Uniswap/Pancake divergence. Uniswap
 * deploys pools from the factory; PancakeSwap deploys from a separate PoolDeployer (`0x41ff9AA7…` on
 * BSC). Verified in both directions — all three current deployments round-trip against
 * `factory.getPool` exactly.
 */
/**
 * ERC-1167 minimal-proxy init code hash.
 *
 * The proxy's creation code EMBEDS the implementation address, so this cannot be a constant — it is
 * recomputed from `poolImplementation`, which means a factory upgrade is caught rather than silently
 * producing dead addresses.
 */
export function cloneInitCodeHash(implementation: Address): `0x${string}` {
  return keccak256(
    `0x3d602d80600a3d3981f3363d3d373d3d3d363d73${implementation
      .slice(2)
      .toLowerCase()}5af43d82803e903d91602b57fd5bf3` as `0x${string}`
  );
}

export function deriveV3PoolAddress(
  deployment: V3Deployment,
  tokenA: Address,
  tokenB: Address,
  poolKey: number,
  keyKind: "fee" | "tickSpacing" = "fee"
): Address {
  const [token0, token1] =
    tokenA.toLowerCase() < tokenB.toLowerCase() ? [tokenA, tokenB] : [tokenB, tokenA];

  // uint24 for a fee-keyed fork, int24 for a spacing-keyed one. NOTE: for every key either fork
  // actually uses these encode IDENTICALLY — ABI int24 and uint24 both zero-pad a positive value to
  // 32 bytes, verified for 1/100/2000. The declaration is here for type honesty and because a
  // negative int24 would sign-extend; it is NOT what makes Slipstream addresses differ. That is the
  // init code hash below.
  const salt = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: keyKind === "fee" ? "uint24" : "int24" }],
      [getAddress(token0), getAddress(token1), poolKey]
    )
  );

  const bytecodeHash = deployment.poolImplementation
    ? cloneInitCodeHash(deployment.poolImplementation)
    : deployment.initCodeHash;
  if (!bytecodeHash) {
    throw new Error(
      `deployment on ${deployment.chain} has neither initCodeHash nor poolImplementation — ` +
        `cannot derive a pool address`
    );
  }

  return getCreate2Address({
    from: deployment.deployer ?? deployment.factory,
    salt,
    bytecodeHash,
  });
}
