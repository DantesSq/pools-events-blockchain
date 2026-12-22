import { encodeAbiParameters, getAddress, getCreate2Address, keccak256, type Address, type Hex } from "viem";

/**
 * CREATE2 pool address derivation for Algebra 1.9 and Algebra Integral:
 * `keccak256(0xff || poolDeployer || keccak256(abi.encode(token0, token1)) || initCodeHash)[12:]`.
 *
 * Unlike Uniswap V3, Algebra has one pool per token pair (no fee tier in the salt) and deploys
 * from a separate `poolDeployer` contract rather than `factory`.
 */
export function deriveAlgebraPoolAddress(
  poolDeployer: Address,
  initCodeHash: Hex,
  tokenA: Address,
  tokenB: Address,
): Address {
  const a = getAddress(tokenA);
  const b = getAddress(tokenB);
  const [token0, token1] = a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a];
  const salt = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }],
      [token0, token1],
    ),
  );
  return getCreate2Address({
    from: getAddress(poolDeployer),
    salt,
    bytecodeHash: initCodeHash,
  });
}
