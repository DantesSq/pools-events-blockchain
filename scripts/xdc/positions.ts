import { formatUnits, isAddressEqual, type Address, type PublicClient } from "viem";
import { getAmountsForLiquidity } from "@/pools/clmm/liquidity-amounts";
import { getSqrtRatioAtTick, Q96, sqrtRatioToPrice } from "@/pools/clmm/tick-math";
import { DEXES, ERC20_ABI, FACTORY_ABI, NFPM_ABI, POOL_ABI, QUOTE_TOKENS } from "./constants";
import { buildPullData } from "./pull-tx";
import type { Config, Position, PositionSpec, Token } from "./types";

/**
 * The on-chain minimum sits this far below the exact amount at the trigger price, so the float
 * rounding of that price can never refuse a pull the rule calls for.
 */
const GUARD_MARGIN_PCT = 1n;
/**
 * The startup estimate is taken while the position sits outside the price (206,000–268,000 gas on
 * live positions). The real pull runs inside or beyond the range, where the same call was estimated
 * at 250,000–355,000, and running out of gas would look just like the guard refusing.
 */
const MIN_GAS_LIMIT = 500_000n;

type Priced = Pick<Position, "soldIsToken0" | "sold" | "quote">;

/** Quote tokens per sold token. */
export function humanPriceAt(position: Priced, sqrtPriceX96: bigint): number {
  return position.soldIsToken0
    ? sqrtRatioToPrice(sqrtPriceX96, position.sold.decimals, position.quote.decimals)
    : 1 / sqrtRatioToPrice(sqrtPriceX96, position.quote.decimals, position.sold.decimals);
}

export function sqrtPriceAt(position: Priced, humanPrice: number): bigint {
  const token1PerToken0 = position.soldIsToken0
    ? humanPrice / 10 ** (position.sold.decimals - position.quote.decimals)
    : 1 / humanPrice / 10 ** (position.quote.decimals - position.sold.decimals);
  return BigInt(Math.floor(Math.sqrt(token1PerToken0) * Number(Q96)));
}

/** How much of the sold token the position holds at a pool price: zero until the sale reaches its range. */
export function soldHeldAt(position: Pick<Position, "soldIsToken0" | "sqrtLowerX96" | "sqrtUpperX96" | "liquidity">, sqrtPriceX96: bigint): bigint {
  const held = getAmountsForLiquidity(sqrtPriceX96, position.sqrtLowerX96, position.sqrtUpperX96, position.liquidity);
  return position.soldIsToken0 ? held.amount0 : held.amount1;
}

/** The on-chain minimums for the trigger and for the late floor. */
export function guardAmounts(
  position: Pick<Position, "soldIsToken0" | "sold" | "quote" | "sqrtLowerX96" | "sqrtUpperX96" | "liquidity" | "triggerPrice" | "lateFloorPrice">,
): { triggerGuard: bigint; lateGuard: bigint } {
  return {
    triggerGuard: (soldHeldAt(position, sqrtPriceAt(position, position.triggerPrice)) * (100n - GUARD_MARGIN_PCT)) / 100n,
    lateGuard: (soldHeldAt(position, sqrtPriceAt(position, position.lateFloorPrice)) * (100n - GUARD_MARGIN_PCT)) / 100n,
  };
}

export async function readLiquidity(client: PublicClient, position: Pick<Position, "nfpm" | "tokenId">): Promise<bigint> {
  const stored = await client.readContract({ address: position.nfpm, abi: NFPM_ABI, functionName: "positions", args: [position.tokenId] });
  return stored[7];
}

export async function readPoolPrices(client: PublicClient, pools: readonly Address[]): Promise<Map<Address, bigint>> {
  const slots = await Promise.all(pools.map((pool) => client.readContract({ address: pool, abi: POOL_ABI, functionName: "slot0" })));
  return new Map(pools.map((pool, index) => [pool, slots[index]![0]]));
}

function quoteRank(token: Address): number {
  const rank = QUOTE_TOKENS.findIndex((quote) => isAddressEqual(quote, token));
  return rank === -1 ? Number.POSITIVE_INFINITY : rank;
}

async function readToken(client: PublicClient, address: Address): Promise<Token> {
  const [symbol, decimals] = await Promise.all([
    client.readContract({ address, abi: ERC20_ABI, functionName: "symbol" }),
    client.readContract({ address, abi: ERC20_ABI, functionName: "decimals" }),
  ]);
  return { address, symbol, decimals };
}

async function discoverSpecs(client: PublicClient, owner: Address): Promise<PositionSpec[]> {
  const specs: PositionSpec[] = [];
  for (const dex of Object.keys(DEXES) as (keyof typeof DEXES)[]) {
    const nfpm = DEXES[dex].nfpm;
    const count = await client.readContract({ address: nfpm, abi: NFPM_ABI, functionName: "balanceOf", args: [owner] });
    const tokenIds = await Promise.all(
      Array.from({ length: Number(count) }, (_, index) => client.readContract({ address: nfpm, abi: NFPM_ABI, functionName: "tokenOfOwnerByIndex", args: [owner, BigInt(index)] })),
    );
    for (const tokenId of tokenIds) specs.push({ dex, tokenId });
  }
  return specs;
}

/** Null for a position with no liquidity. */
async function loadPosition(client: PublicClient, config: Config, spec: PositionSpec, wallet: Address): Promise<Position | null> {
  const key = `${spec.dex}:${spec.tokenId}`;
  const { nfpm, factory } = DEXES[spec.dex];
  const [nftOwner, stored] = await Promise.all([
    client.readContract({ address: nfpm, abi: NFPM_ABI, functionName: "ownerOf", args: [spec.tokenId] }),
    client.readContract({ address: nfpm, abi: NFPM_ABI, functionName: "positions", args: [spec.tokenId] }),
  ]);
  const [, , token0, token1, feeTier, tickLower, tickUpper, liquidity] = stored;
  if (liquidity === 0n) return null;
  if (!isAddressEqual(nftOwner, wallet)) {
    if (!config.dryRun) throw new Error(`${key} belongs to ${nftOwner}, not to the bot's wallet ${wallet}`);
    console.warn(`  ${key} belongs to ${nftOwner}, not to ${wallet} (dry run goes on)`);
  }

  const [rank0, rank1] = [quoteRank(token0), quoteRank(token1)];
  if (rank0 === rank1) throw new Error(`${key}: neither ${token0} nor ${token1} is in QUOTE_TOKENS, so the sold side is unknown`);
  const soldIsToken0 = rank1 < rank0;
  const [pool, sold, quote] = await Promise.all([
    client.readContract({ address: factory, abi: FACTORY_ABI, functionName: "getPool", args: [token0, token1, feeTier] }),
    readToken(client, soldIsToken0 ? token0 : token1),
    readToken(client, soldIsToken0 ? token1 : token0),
  ]);

  const priced = { soldIsToken0, sold, quote };
  const sqrtLowerX96 = getSqrtRatioAtTick(tickLower);
  const sqrtUpperX96 = getSqrtRatioAtTick(tickUpper);
  const edges = [humanPriceAt(priced, sqrtLowerX96), humanPriceAt(priced, sqrtUpperX96)];
  const rangeHigh = Math.max(...edges);
  const rangeLow = Math.min(...edges);
  const width = rangeHigh - rangeLow;

  const triggerPrice = spec.triggerPrice ?? rangeHigh - (width * (spec.triggerCrossedPct ?? config.triggerCrossedPct)) / 100;
  if (!(triggerPrice >= rangeLow && triggerPrice < rangeHigh)) {
    throw new Error(`${key}: trigger ${triggerPrice} is outside the position's range ${rangeLow}–${rangeHigh}`);
  }
  const lateFloorPrice = Math.max(triggerPrice, rangeHigh - (width * config.lateFloorCrossedPct) / 100);

  const sized = { soldIsToken0, sqrtLowerX96, sqrtUpperX96, liquidity };
  const { triggerGuard, lateGuard } = guardAmounts({ ...priced, ...sized, triggerPrice, lateFloorPrice });
  if (triggerGuard === 0n || lateGuard === 0n) throw new Error(`${key}: the position is too small for a price guard (it would be zero)`);

  // Simulated as the NFT's owner: an unguarded pull must pass, and a guarded one must be refused while the price is above the trigger.
  const pullable = { tokenId: spec.tokenId, liquidity, soldIsToken0 };
  const sqrtNow = (await readPoolPrices(client, [pool])).get(pool)!;
  const gasEstimate = await client.estimateGas({ account: nftOwner, to: nfpm, data: buildPullData(pullable, 0n, nftOwner) });
  if (soldHeldAt(sized, sqrtNow) < triggerGuard) {
    const refused = await client.call({ account: nftOwner, to: nfpm, data: buildPullData(pullable, triggerGuard, nftOwner) }).then(() => false, () => true);
    if (!refused) throw new Error(`${key}: the position manager did not refuse a guarded pull at the current price`);
  }
  const paddedGas = gasEstimate * 2n;

  return {
    key, dex: spec.dex, tokenId: spec.tokenId, nfpm, pool, sold, quote, soldIsToken0, feeTier,
    sqrtLowerX96, sqrtUpperX96, liquidity, rangeHigh, rangeLow, triggerPrice, lateFloorPrice, triggerGuard, lateGuard,
    gasLimit: paddedGas > MIN_GAS_LIMIT ? paddedGas : MIN_GAS_LIMIT,
    state: "armed", attempts: [], latePullsReverted: 0, lastSeenPrice: humanPriceAt(priced, sqrtNow),
  };
}

/** The positions named in POSITIONS, or every position with liquidity that the wallet holds on the known DEXes. */
export async function loadPositions(client: PublicClient, config: Config, wallet: Address): Promise<Position[]> {
  const specs = config.positionSpecs.length > 0 ? config.positionSpecs : await discoverSpecs(client, wallet);
  const positions: Position[] = [];
  for (const spec of specs) {
    const position = await loadPosition(client, config, spec, wallet);
    if (position) positions.push(position);
    else console.log(`  ${spec.dex}:${spec.tokenId} has no liquidity, skipped`);
  }
  return positions;
}

export function formatPrice(price: number): string {
  return price.toPrecision(6);
}

export function describePosition(position: Position): string {
  const now = position.lastSeenPrice === undefined ? "?" : formatPrice(position.lastSeenPrice);
  const guard = `${formatUnits(position.triggerGuard, position.sold.decimals)} ${position.sold.symbol}`;
  return (
    `[${position.key}] ${position.sold.symbol}/${position.quote.symbol} ${position.feeTier / 10_000}% | ` +
    `range ${formatPrice(position.rangeLow)}–${formatPrice(position.rangeHigh)} | now ${now} | ` +
    `trigger ${formatPrice(position.triggerPrice)} (needs ${guard}) | late floor ${formatPrice(position.lateFloorPrice)} | ` +
    `gas limit ${position.gasLimit} | ${position.state}${position.attempts.length > 0 ? `, ${position.attempts.length} pull(s) pending` : ""}`
  );
}
