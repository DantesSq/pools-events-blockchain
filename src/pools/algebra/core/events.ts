import { decodeEventLog, getAddress, parseAbiItem, zeroAddress, type Address, type Hex } from "viem";
import type { AlgebraEventLog, AlgebraPoolCreated, AlgebraPoolEvent } from "./types";

/** Shared by both Algebra 1.9 and Algebra Integral factories (`0x91ccaa7a…`). */
export const ALGEBRA_FACTORY_POOL_EVENT = parseAbiItem(
  "event Pool(address indexed token0, address indexed token1, address pool)"
);

/** Algebra 1.9 pool state events (Swap/Mint/Burn match canonical Uniswap V3 topic0s). */
export const ALGEBRA_V19_SWAP_EVENT = parseAbiItem(
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 price, uint128 liquidity, int24 tick)"
);

export const ALGEBRA_MINT_EVENT = parseAbiItem(
  "event Mint(address sender, address indexed owner, int24 indexed bottomTick, int24 indexed topTick, uint128 liquidityAmount, uint256 amount0, uint256 amount1)"
);

export const ALGEBRA_V19_BURN_EVENT = parseAbiItem(
  "event Burn(address indexed owner, int24 indexed bottomTick, int24 indexed topTick, uint128 liquidityAmount, uint256 amount0, uint256 amount1)"
);

/** `0x8a89de70856bccec096661388f305b9a75f5f65cb0d8a0e1e803c39dabedb57f` */
export const ALGEBRA_V19_FEE_EVENT = parseAbiItem(
  "event Fee(uint16 feeZto, uint16 feeOtz)"
);

/** `0x01413b1d5d4c359e9a0daa7909ecda165f6e8c51fe2ff529d74b22a5a7c02645` — shared by 1.9 and Integral. */
export const ALGEBRA_TICK_SPACING_EVENT = parseAbiItem(
  "event TickSpacing(int24 newTickSpacing)"
);

/** Algebra Integral 1.2.2 pool state events (verified on Arbitrum Camelot V4). */
/** `0x121cb44ee54098b1a04743c487e7460d8dd429b27f88b1f4d4767396e1a59f79` */
export const ALGEBRA_INTEGRAL_SWAP_EVENT = parseAbiItem(
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 price, uint128 liquidity, int24 tick, uint24 overrideFee, uint24 pluginFee)"
);

/** `0x932214d4a69c27c086643126ed97c32681da179064c678836c173f99bd13ca01` */
export const ALGEBRA_INTEGRAL_BURN_EVENT = parseAbiItem(
  "event Burn(address indexed owner, int24 indexed bottomTick, int24 indexed topTick, uint128 liquidityAmount, uint256 amount0, uint256 amount1, uint24 pluginFee)"
);

/** `0x598b9f043c813aa6be3426ca60d1c65d17256312890be5118dab55b0775ebe2a` */
export const ALGEBRA_INTEGRAL_FEE_EVENT = parseAbiItem(
  "event Fee(uint16 fee)"
);

/** `0x27a3944eff2135a57675f17e72501038982b73620d01f794c72e93d61a3932a2` */
export const ALGEBRA_INTEGRAL_PLUGIN_EVENT = parseAbiItem(
  "event Plugin(address newPluginAddress)"
);

/** `0x3a6271b36c1b44bd6a0a0d56230602dc6919b7c17af57254306fadf5fee69dc3` */
export const ALGEBRA_INTEGRAL_PLUGIN_CONFIG_EVENT = parseAbiItem(
  "event PluginConfig(uint8 newPluginConfig)"
);

export function decodeAlgebraPoolCreated(log: AlgebraEventLog): AlgebraPoolCreated {
  const { args } = decodeEventLog({
    abi: [ALGEBRA_FACTORY_POOL_EVENT],
    data: log.data,
    topics: log.topics as [Hex, ...Hex[]],
    strict: true,
  });
  const token0 = getAddress(args.token0).toLowerCase() as Address;
  const token1 = getAddress(args.token1).toLowerCase() as Address;
  const pool = getAddress(args.pool).toLowerCase() as Address;
  if (token0 === zeroAddress || token0 >= token1 || pool === zeroAddress) {
    throw new Error("Invalid Algebra Pool event fields");
  }
  return { token0, token1, pool };
}

export function decodeAlgebraV19Swap(log: AlgebraEventLog): AlgebraPoolEvent {
  const { args } = decodeEventLog({
    abi: [ALGEBRA_V19_SWAP_EVENT],
    data: log.data,
    topics: log.topics as [Hex, ...Hex[]],
    strict: true,
  });
  return { kind: "swap", sqrtPriceX96: args.price, liquidity: args.liquidity, tick: Number(args.tick) };
}

export function decodeAlgebraMint(log: AlgebraEventLog): AlgebraPoolEvent {
  const { args } = decodeEventLog({
    abi: [ALGEBRA_MINT_EVENT],
    data: log.data,
    topics: log.topics as [Hex, ...Hex[]],
    strict: true,
  });
  return {
    kind: "liquidity",
    tickLower: Number(args.bottomTick),
    tickUpper: Number(args.topTick),
    liquidityDelta: args.liquidityAmount,
  };
}

export function decodeAlgebraV19Burn(log: AlgebraEventLog): AlgebraPoolEvent {
  const { args } = decodeEventLog({
    abi: [ALGEBRA_V19_BURN_EVENT],
    data: log.data,
    topics: log.topics as [Hex, ...Hex[]],
    strict: true,
  });
  return {
    kind: "liquidity",
    tickLower: Number(args.bottomTick),
    tickUpper: Number(args.topTick),
    liquidityDelta: -args.liquidityAmount,
  };
}

export function decodeAlgebraV19Fee(log: AlgebraEventLog): AlgebraPoolEvent {
  const { args } = decodeEventLog({
    abi: [ALGEBRA_V19_FEE_EVENT],
    data: log.data,
    topics: log.topics as [Hex, ...Hex[]],
    strict: true,
  });
  return { kind: "fee", feeZto: Number(args.feeZto), feeOtz: Number(args.feeOtz) };
}

export function decodeAlgebraTickSpacing(log: AlgebraEventLog): AlgebraPoolEvent {
  const { args } = decodeEventLog({
    abi: [ALGEBRA_TICK_SPACING_EVENT],
    data: log.data,
    topics: log.topics as [Hex, ...Hex[]],
    strict: true,
  });
  return { kind: "tick-spacing", tickSpacing: Number(args.newTickSpacing) };
}

export function decodeAlgebraIntegralSwap(log: AlgebraEventLog): AlgebraPoolEvent {
  const { args } = decodeEventLog({
    abi: [ALGEBRA_INTEGRAL_SWAP_EVENT],
    data: log.data,
    topics: log.topics as [Hex, ...Hex[]],
    strict: true,
  });
  return {
    kind: "swap",
    sqrtPriceX96: args.price,
    liquidity: args.liquidity,
    tick: Number(args.tick),
    zeroForOne: args.amount0 > 0n,
    overrideFee: Number(args.overrideFee),
    pluginFee: Number(args.pluginFee),
  };
}

export function decodeAlgebraIntegralBurn(log: AlgebraEventLog): AlgebraPoolEvent {
  const { args } = decodeEventLog({
    abi: [ALGEBRA_INTEGRAL_BURN_EVENT],
    data: log.data,
    topics: log.topics as [Hex, ...Hex[]],
    strict: true,
  });
  return {
    kind: "liquidity",
    tickLower: Number(args.bottomTick),
    tickUpper: Number(args.topTick),
    liquidityDelta: -args.liquidityAmount,
  };
}

export function decodeAlgebraIntegralFee(log: AlgebraEventLog): AlgebraPoolEvent {
  const { args } = decodeEventLog({
    abi: [ALGEBRA_INTEGRAL_FEE_EVENT],
    data: log.data,
    topics: log.topics as [Hex, ...Hex[]],
    strict: true,
  });
  const fee = Number(args.fee);
  return { kind: "fee", feeZto: fee, feeOtz: fee };
}

export function decodeAlgebraIntegralPlugin(log: AlgebraEventLog): AlgebraPoolEvent {
  const { args } = decodeEventLog({
    abi: [ALGEBRA_INTEGRAL_PLUGIN_EVENT],
    data: log.data,
    topics: log.topics as [Hex, ...Hex[]],
    strict: true,
  });
  return { kind: "plugin", plugin: getAddress(args.newPluginAddress).toLowerCase() as Address };
}

export function decodeAlgebraIntegralPluginConfig(log: AlgebraEventLog): AlgebraPoolEvent {
  const { args } = decodeEventLog({
    abi: [ALGEBRA_INTEGRAL_PLUGIN_CONFIG_EVENT],
    data: log.data,
    topics: log.topics as [Hex, ...Hex[]],
    strict: true,
  });
  return { kind: "plugin-config", pluginConfig: Number(args.newPluginConfig) };
}
