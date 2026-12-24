import { defineChain, parseAbi, type Address } from "viem";

export const xdc = defineChain({
  id: 50,
  name: "XDC Network",
  nativeCurrency: { name: "XDC", symbol: "XDC", decimals: 18 },
  rpcUrls: { default: { http: ["https://erpc.xinfin.network"] } },
});

/** Another Uniswap-v3 fork on this chain is one more entry here. */
export const DEXES = {
  oku: { nfpm: "0x743e03cceb4af2efa3cc76838f6e8b50b63f184c", factory: "0xcb2436774c3e191c85056d248ef4260ce5f27a9d" },
  xswap: { nfpm: "0x6d22833398772d7da9a7cbcfdee98342cce154d4", factory: "0x30f317a9ec0f0d06d5de0f8d248ec3506b7e4a8a" },
} as const satisfies Record<string, { nfpm: Address; factory: Address }>;

export type DexKey = keyof typeof DEXES;

/**
 * A position is priced in the first of these that its pool holds; the pool's other token is the one
 * being sold into it. USDC, xUSDT, WXDC.
 */
export const QUOTE_TOKENS: readonly Address[] = [
  "0xfa2958cb79b0491cc627c1557f441ef849ca8eb1",
  "0xd4b5f10d61916bd6e0860144a91ac658de8a1437",
  "0x951857744785e80e2de051c32ee7b25f9c458c42",
];

/**
 * Masternodes' block-signing and randomize contracts. Calls to them are about 85% of all pending
 * transactions and arrive 250–350 at once every 15 blocks; none of them can move a pool.
 */
export const VALIDATOR_CONTRACTS: ReadonlySet<string> = new Set([
  "0x0000000000000000000000000000000000000089",
  "0x0000000000000000000000000000000000000090",
]);

/** XinFin's own nodes: the only public ones that answer txpool_content. */
export const PUBLIC_RPCS: readonly string[] = [
  "https://earpc.xinfin.network",
  "https://erpc.xinfin.network",
  "https://rpc1.xinfin.network",
  "https://rpc.xinfin.network",
];

export const DEFAULT_WATCHED_SENDER: Address = "0xe657de2a804f9986db232706933c5b9d48a7a510";

export const MAX_UINT128 = (1n << 128n) - 1n;

export const NFPM_ABI = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  "function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline) params) payable returns (uint256 amount0, uint256 amount1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max) params) payable returns (uint256 amount0, uint256 amount1)",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
  "event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)",
]);

export const FACTORY_ABI = parseAbi(["function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)"]);

export const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
]);

export const ERC20_ABI = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);
