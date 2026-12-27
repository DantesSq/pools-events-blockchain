import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { toHex, zeroAddress, type Address } from "viem";
import { SLIPSTREAM_CREATED_3 } from "@/pools/v3/protocols/aerodrome/__fixtures__/pool-created";
import { AERODROME_SLIPSTREAM_BASE_3 } from "@/pools/v3/protocols/aerodrome/chains/base";
import { swapEvent } from "@/pools/v3/protocols/uniswap/__fixtures__/pool-events";
import { getSqrtRatioAtTick } from "@/pools/v3/core/tick-math";
import { listPoolsByTokens } from "@/tracker/db/repositories/pools";
import { decodeCreationLog } from "@/tracker/discovery/creation-logs";
import { discoveryDeployments, findDiscoveryDeployment } from "@/tracker/discovery/targets";
import type { RegistryRecord } from "@/tracker/discovery/types";
import type { BlockHeader } from "@/tracker/logs/types";
import { branch, chainHarness, log } from "@/tracker/state/__tests__/fixtures/chain";
import type { StateLog } from "@/tracker/state/stream";
import type { PoolId } from "@/tracker/state/undo-journal";
import type { TokenMetadata } from "@/tracker/tokens";
import type { FactoryFee } from "@/tracker/v2/fees/factory-fees";
import { createV2Stream, type V2TrackedState } from "@/tracker/v2/state";
import { DAI, record, registryDb, syncLog, TGT, token, USDC, WETH, whitelist } from "@/tracker/v2/__tests__/fixtures/pairs";
import { V3PoolFees } from "@/tracker/v3/fees/pool-fees";
import { selectV3Eligible } from "@/tracker/v3/selection/eligible";
import { createV3Stream, type V3TrackedState } from "@/tracker/v3/state";
import { v3Pool } from "@/tracker/v3/__tests__/fixtures/registry";
import { createV4Stream, type V4TrackedState } from "@/tracker/v4/state";
import { MANAGER, v4Pool } from "@/tracker/v4/__tests__/fixtures/registry";
import { REDIS_SERVER, TestRedis } from "../__fixtures__/test-redis";
import {
  HEAD_TTL_MS, epochKey, headKey, parseEpoch, parseHead, parsePool, parseTokenTable, parseTokenTableRev, poolKey, tokensKey, tokensRevKey,
  type WireHead, type WireSolidlyPool, type WireV2Pool, type WireV3Pool, type WireV4Pool,
} from "../contract";
import { RedisPublisher } from "../publisher";

const quiet = { info() {}, warn() {}, error() {} };
const chain = branch(14);
const timed = (number: number): BlockHeader => ({ ...chain[number]!, timestamp: 1_700_000_000n + BigInt(number) * 12n });
const FACTORY = discoveryDeployments("ETH").find(({ target }) => target.family === "v2" && target.protocol === "uniswap")!.target.sourceAddress;

const v2Pair = (a: Address, b: Address, protocol = "uniswap"): RegistryRecord => ({ ...record(a, b), sourceAddress: FACTORY, protocol });
const [A, B, C] = [v2Pair(WETH!, USDC!), v2Pair(WETH!, token(3)), v2Pair(USDC!, token(3))];
const reserves = (reserve0: bigint, reserve1 = reserve0, blockNumber = 9n): V2TrackedState => ({ reserve0, reserve1, blockNumber });

const metadata = (decimals: number, symbol: string): TokenMetadata => ({ decimals, symbol });
const allTokens = new Map<Address, TokenMetadata>(Array.from({ length: 200 }, (_, n) => [token(n), metadata(18, `T${n}`)] as const));

function v2Stream(states: [PoolId, V2TrackedState][], cursor = 9) {
  return createV2Stream({ chain: "ETH", reorgDepth: 4, initial: { cursor: chain[cursor]!, states: new Map(states) } });
}

function apply(stream: { applyPage: ReturnType<typeof v2Stream>["applyPage"] }, number: number, logs: StateLog[]) {
  const header = chain[number]!;
  stream.applyPage({ from: header.number, to: header.number, logs }, header, [header]);
}

/** WETH and USDC hubs, USDC a stablecoin, TGT a target, DAI a connector; address(0) follows WETH */
function listed() {
  const made = whitelist([[WETH!, "hub"], [USDC!, "hub"], [TGT!, "target"], [DAI!, "connector"]]);
  made.tokens.get(USDC!)!.stablecoin = true;
  return made;
}

const maybe = REDIS_SERVER ? describe : describe.skip;

maybe("Redis publisher", () => {
  const redis = new TestRedis();
  const open: RedisPublisher[] = [];
  beforeAll(() => redis.start());
  afterEach(async () => {
    for (const publisher of open.splice(0)) await publisher.close();
    await redis.ask("FLUSHALL");
  });
  afterAll(() => redis.stop());

  function publisher(records: readonly RegistryRecord[], options: Partial<ConstructorParameters<typeof RedisPublisher>[0]> = {}) {
    const made = new RedisPublisher({ url: redis.url, chain: "ETH", db: registryDb(records), tokens: allTokens, log: quiet, retryMs: 0, ...options });
    open.push(made);
    return made;
  }

  const pool = async <T>(stream: string, id: string) => parsePool(await redis.get(poolKey("ETH", stream, id))) as T | null;
  const head = async (stream: string) => parseHead(await redis.get(headKey("ETH", stream)));
  const tokenTable = async () => parseTokenTable(await redis.get(tokensKey("ETH")));
  const tableRev = async () => parseTokenTableRev(await redis.get(tokensRevKey("ETH")));

  it("writes an epoch, every priceable pool, one entry naming them and the head", async () => {
    const p = publisher([A, B], { now: () => 5_000 });
    const result = await p.publishV2(v2Stream([[A.poolId, reserves(10n, 20n)], [B.poolId, reserves(30n, 40n)]]), timed(9));
    expect(result).toEqual({ kind: "published", records: 2, removed: 0 });
    expect(parseEpoch(await redis.get(epochKey("ETH")))).toEqual({ v: 1, epoch: 5_000, startedAt: 5_000 });
    expect(await pool<WireV2Pool>("v2", A.poolId)).toEqual({
      v: 1, chain: "ETH", stream: "v2", id: A.poolId, family: "v2", protocol: "uniswap", factory: FACTORY,
      token0: { address: A.token0, decimals: 18, symbol: "T1" }, token1: { address: A.token1, decimals: 18, symbol: "T2" },
      block: 9, reserve0: "10", reserve1: "20", feeBps: 30,
    });
    expect(await head("v2")).toEqual({
      v: 1, epoch: 5_000, stream: "v2", block: 9, hash: chain[9]!.hash, blockTime: 1_700_000_108, publishedAt: 5_000, pools: 2,
    } satisfies WireHead);
    const ttl = await redis.ask("PTTL", headKey("ETH", "v2")) as number;
    expect(ttl).toBeGreaterThan(HEAD_TTL_MS - 5_000);
    expect(ttl).toBeLessThanOrEqual(HEAD_TTL_MS);
    expect(await redis.changes("ETH")).toEqual([
      { v: 1, epoch: 5_000, seq: 0, kind: "reset" },
      { v: 1, epoch: 5_000, seq: 1, kind: "step", stream: "v2", block: 9, changed: [A.poolId, B.poolId], removed: [] },
    ]);
  });

  it("holds back a pool whose fee is the factory's to tell until the fee is read: no record, no count in the head, nothing to remove", async () => {
    const aerodrome = v2Pair(USDC!, token(3), "aerodrome");
    const fees = new Map<PoolId, FactoryFee>();
    const p = publisher([A, aerodrome]);
    const stream = v2Stream([[A.poolId, reserves(10n)], [aerodrome.poolId, reserves(30n)]]);
    expect(await p.publishV2(stream, timed(9), fees)).toEqual({ kind: "published", records: 1, removed: 0 });
    expect(await pool("v2", aerodrome.poolId)).toBeNull();
    expect((await head("v2"))?.pools).toBe(1);
    apply(stream, 10, [syncLog(chain[10]!, aerodrome.poolId, 31n, 30n)]);
    expect(await p.publishV2(stream, timed(10), fees)).toEqual({ kind: "published", records: 0, removed: 0 });
    expect((await redis.changes("ETH")).at(-1)).toMatchObject({ kind: "step", block: 10, changed: [], removed: [] });
    // and with no fees given at all, as a caller without a fee reader publishes
    apply(stream, 11, [syncLog(chain[11]!, aerodrome.poolId, 32n, 30n)]);
    expect(await p.publishV2(stream, timed(11))).toEqual({ kind: "published", records: 0, removed: 0 });
  });

  it("writes such a pool as a solidly record once its fee is read, with no state change to announce it", async () => {
    const aerodrome = v2Pair(USDC!, token(3), "aerodrome");
    const fees = new Map<PoolId, FactoryFee>();
    const p = publisher([A, aerodrome]);
    const stream = v2Stream([[A.poolId, reserves(10n)], [aerodrome.poolId, reserves(30n, 40n)]]);
    await p.publishV2(stream, timed(9), fees);
    apply(stream, 10, []);
    fees.set(aerodrome.poolId, { stable: true, feeBps: 5 });
    expect(await p.publishV2(stream, timed(10), fees)).toEqual({ kind: "published", records: 1, removed: 0 });
    expect(await pool<WireSolidlyPool>("v2", aerodrome.poolId)).toEqual({
      v: 1, chain: "ETH", stream: "v2", id: aerodrome.poolId, family: "solidly", protocol: "aerodrome", factory: FACTORY,
      token0: { address: aerodrome.token0, decimals: 18, symbol: "T2" }, token1: { address: aerodrome.token1, decimals: 18, symbol: "T3" },
      // the block of its reserves, which the fee did not move
      block: 9, reserve0: "30", reserve1: "40", stable: true, feeBps: 5,
    });
    expect(await head("v2")).toMatchObject({ block: 10, pools: 2 });
    expect((await redis.changes("ETH")).at(-1)).toMatchObject({ kind: "step", block: 10, changed: [aerodrome.poolId], removed: [] });
    // the same fee object: nothing to write
    apply(stream, 11, []);
    expect(await p.publishV2(stream, timed(11), fees)).toEqual({ kind: "published", records: 0, removed: 0 });
  });

  it("writes it again when only its fee changes, at a head that stands still too, and withdraws it when the fee is lost", async () => {
    const aerodrome = v2Pair(USDC!, token(3), "aerodrome");
    const fees = new Map<PoolId, FactoryFee>([[aerodrome.poolId, { stable: false, feeBps: 30 }]]);
    const p = publisher([A, aerodrome]);
    const stream = v2Stream([[A.poolId, reserves(10n)], [aerodrome.poolId, reserves(30n)]]);
    expect(await p.publishV2(stream, timed(9), fees)).toEqual({ kind: "published", records: 2, removed: 0 });
    expect(await pool<WireSolidlyPool>("v2", aerodrome.poolId)).toMatchObject({ family: "solidly", stable: false, feeBps: 30 });

    fees.set(aerodrome.poolId, { stable: false, feeBps: 100 });
    expect(await p.publishV2(stream, timed(9), fees)).toEqual({ kind: "published", records: 1, removed: 0 });
    expect(await pool<WireSolidlyPool>("v2", aerodrome.poolId)).toMatchObject({ feeBps: 100, block: 9 });
    expect((await redis.changes("ETH")).at(-1)).toMatchObject({ kind: "step", block: 9, changed: [aerodrome.poolId], removed: [] });

    fees.delete(aerodrome.poolId);
    apply(stream, 10, []);
    expect(await p.publishV2(stream, timed(10), fees)).toEqual({ kind: "published", records: 0, removed: 1 });
    expect(await pool("v2", aerodrome.poolId)).toBeNull();
    expect(await head("v2")).toMatchObject({ block: 10, pools: 1 });
    expect((await redis.changes("ETH")).at(-1)).toMatchObject({ kind: "step", block: 10, changed: [], removed: [aerodrome.poolId] });

    fees.set(aerodrome.poolId, { stable: false, feeBps: 30 });
    apply(stream, 11, [syncLog(chain[11]!, aerodrome.poolId, 31n, 30n)]);
    expect(await p.publishV2(stream, timed(11), fees)).toEqual({ kind: "published", records: 1, removed: 0 });
    expect(await pool<WireSolidlyPool>("v2", aerodrome.poolId)).toMatchObject({ reserve0: "31", feeBps: 30, block: 11 });
  });

  it("then writes only what changed, with an entry for a block that changed nothing", async () => {
    const p = publisher([A, B]);
    const stream = v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n)]]);
    await p.publishV2(stream, timed(9));
    apply(stream, 10, [syncLog(chain[10]!, B.poolId, 31n, 41n)]);
    // a record written behind the publisher's back shows whether A is written again
    await redis.ask("SET", poolKey("ETH", "v2", A.poolId), "untouched");
    expect(await p.publishV2(stream, timed(10))).toEqual({ kind: "published", records: 1, removed: 0 });
    expect(await redis.get(poolKey("ETH", "v2", A.poolId))).toBe("untouched");
    expect(await pool<WireV2Pool>("v2", B.poolId)).toMatchObject({ reserve0: "31", reserve1: "41", block: 10 });
    apply(stream, 11, []);
    expect(await p.publishV2(stream, timed(11))).toEqual({ kind: "published", records: 0, removed: 0 });
    expect((await redis.changes("ETH")).slice(2)).toMatchObject([
      { seq: 2, block: 10, changed: [B.poolId], removed: [] },
      { seq: 3, block: 11, changed: [], removed: [] },
    ]);
    expect(await head("v2")).toMatchObject({ block: 11, pools: 2 });
  });

  it("refreshes the head of a stream that stands still, without an entry", async () => {
    let now = 5_000;
    const p = publisher([A], { now: () => now });
    const stream = v2Stream([[A.poolId, reserves(10n)]]);
    await p.publishV2(stream, timed(9));
    now = 17_000;
    await p.publishV2(stream, timed(9));
    expect(await head("v2")).toMatchObject({ block: 9, publishedAt: 17_000 });
    expect((await redis.changes("ETH")).length).toBe(2);
  });

  it("removes a pool that is evicted or emptied, and brings back one that fills", async () => {
    const p = publisher([A, B, C]);
    const stream = v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n)], [C.poolId, reserves(0n)]]);
    await p.publishV2(stream, timed(9));
    expect(await redis.pools("ETH", "v2")).toEqual([A.poolId, B.poolId].sort());
    stream.evict([A.poolId]);
    apply(stream, 10, [syncLog(chain[10]!, B.poolId, 0n, 0n), syncLog(chain[10]!, C.poolId, 7n, 8n, 1)]);
    expect(await p.publishV2(stream, timed(10))).toEqual({ kind: "published", records: 1, removed: 2 });
    expect(await redis.pools("ETH", "v2")).toEqual([C.poolId]);
    expect((await redis.changes("ETH")).at(-1)).toMatchObject({ changed: [C.poolId], removed: [B.poolId, A.poolId] });
    expect(await head("v2")).toMatchObject({ pools: 1 });
    // an evicted pool may come back
    stream.admit([[A.poolId, reserves(11n, 11n, 10n)]], chain[10]!);
    await p.publishV2(stream, timed(10));
    expect(await redis.pools("ETH", "v2")).toEqual([A.poolId, C.poolId].sort());
  });

  it("removes a pool while it is resyncing, though its state has not changed", async () => {
    const p = publisher([A, B]);
    const stream = v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n)]]);
    await p.publishV2(stream, timed(9));
    stream.markResyncing([A.poolId]);
    expect(await p.publishV2(stream, timed(9))).toEqual({ kind: "published", records: 0, removed: 1 });
    expect(await redis.pools("ETH", "v2")).toEqual([B.poolId]);
    stream.admit([[A.poolId, reserves(12n, 13n, 9n)]], chain[9]!);
    await p.publishV2(stream, timed(9));
    expect(await pool<WireV2Pool>("v2", A.poolId)).toMatchObject({ reserve0: "12", reserve1: "13" });
  });

  it("publishes a pool once its token's decimals are known, with no log of its own", async () => {
    const known = new Map([...allTokens].filter(([address]) => address !== token(3)));
    const p = publisher([A, B], { tokens: known });
    const stream = v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n)]]);
    await p.publishV2(stream, timed(9));
    expect(await redis.pools("ETH", "v2")).toEqual([A.poolId]);
    known.set(token(3), metadata(6, "LATE"));
    apply(stream, 10, []);
    expect(await p.publishV2(stream, timed(10))).toEqual({ kind: "published", records: 1, removed: 0 });
    expect((await pool<WireV2Pool>("v2", B.poolId))?.token1).toEqual({ address: token(3), decimals: 6, symbol: "LATE" });
    apply(stream, 11, []);
    expect(await p.publishV2(stream, timed(11))).toMatchObject({ records: 0 });
  });

  it("takes a rolled back pool back to its earlier record, in an entry of a lower block", async () => {
    const p = publisher([A]);
    const stream = v2Stream([[A.poolId, reserves(10n)]]);
    apply(stream, 10, [syncLog(chain[10]!, A.poolId, 11n, 11n)]);
    apply(stream, 11, [syncLog(chain[11]!, A.poolId, 99n, 99n)]);
    await p.publishV2(stream, timed(11));
    stream.rollback(chain[10]!);
    await p.publishV2(stream, timed(10));
    expect(await pool<WireV2Pool>("v2", A.poolId)).toMatchObject({ reserve0: "11", block: 10 });
    expect((await redis.changes("ETH")).at(-1)).toMatchObject({ block: 10, changed: [A.poolId] });
  });

  it("writes everything again for a replaced stream", async () => {
    const p = publisher([A, B]);
    await p.publishV2(v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n)]]), timed(9));
    const next = v2Stream([[B.poolId, reserves(31n, 31n, 12n)]], 12);
    expect(await p.publishV2(next, timed(12))).toEqual({ kind: "published", records: 1, removed: 1 });
    expect(await redis.pools("ETH", "v2")).toEqual([B.poolId]);
  });

  it("publishes v3 and v4 pools with their band, under their own streams", async () => {
    const hooks = "0x0000000000000000000000000000000000000080";
    const [a, b, c] = [v3Pool(WETH!, USDC!, { fee: 500, tickSpacing: 10 }), v4Pool(WETH!, USDC!), v4Pool(WETH!, USDC!, { hooks })];
    const p = publisher([a, b, c]);
    const band = { lower: -120, upper: 120, sorted: [-60, 60], ticks: new Map([
      [-60, { liquidityGross: 1_000n, liquidityNet: 1_000n }], [60, { liquidityGross: 1_000n, liquidityNet: -1_000n }]]) };
    const v3: V3TrackedState = { sqrtPriceX96: 2n ** 96n, tick: 0, fee: 500, liquidity: 1_000n, blockNumber: 9n, band };
    const v4: V4TrackedState = { sqrtPriceX96: 2n ** 96n, tick: 0, protocolFee: 4_096, lpFee: 3_000, liquidity: 1_000n, blockNumber: 9n, band };
    await p.publishV3(createV3Stream({ chain: "ETH", reorgDepth: 4, initial: { cursor: chain[9]!, states: new Map([[a.poolId, v3]]) } }), timed(9));
    await p.publishV4(createV4Stream({ chain: "ETH", poolManager: MANAGER, reorgDepth: 4, initial: { cursor: chain[9]!, states: new Map([[b.poolId, v4], [c.poolId, v4]]) } }), timed(9));
    const depth = { sqrtPriceX96: String(2n ** 96n), tick: 0, liquidity: "1000", band: { lower: -120, upper: 120 }, ticks: [[-60, "1000"], [60, "-1000"]] as [number, string][] };
    expect(await pool<WireV3Pool>("v3", a.poolId)).toMatchObject({ family: "v3", factory: a.sourceAddress, fee: 500, tickSpacing: 10, ...depth });
    expect(await pool<WireV4Pool>(`v4:${MANAGER}`, b.poolId)).toMatchObject({
      family: "v4", poolManager: MANAGER, hooks: "0x0000000000000000000000000000000000000000", lpFee: 3_000, protocolFee: 4_096, tickSpacing: 60, ...depth,
    });
    // the pool key's hooks, which the consumer needs to swap
    expect(await pool<WireV4Pool>(`v4:${MANAGER}`, c.poolId)).toMatchObject({ family: "v4", hooks });
    expect(await head("v3")).toMatchObject({ stream: "v3", pools: 1 });
    expect(await head(`v4:${MANAGER}`)).toMatchObject({ stream: `v4:${MANAGER}`, pools: 2 });
    expect((await redis.changes("ETH")).map((change) => change.kind === "step" ? [change.seq, change.stream] : change.kind)).toEqual(["reset", [1, "v3"], [2, `v4:${MANAGER}`]]);
  });

  it("publishes the v3 pools of every fork in the one v3 stream, each under its own protocol and factory", async () => {
    const forks = [
      v3Pool(WETH!, USDC!, { fee: 500, tickSpacing: 10 }),
      v3Pool(WETH!, USDC!, { fee: 3000, tickSpacing: 60, protocol: "sushiswap" }),
      v3Pool(WETH!, USDC!, { fee: 2500, tickSpacing: 50, protocol: "pancakeswap" }),
    ];
    const p = publisher(forks);
    const band = { lower: -200, upper: 200, sorted: [-50, 50], ticks: new Map([
      [-50, { liquidityGross: 1_000n, liquidityNet: 1_000n }], [50, { liquidityGross: 1_000n, liquidityNet: -1_000n }]]) };
    const states = new Map<PoolId, V3TrackedState>(forks.map((fork) => [fork.poolId,
      { sqrtPriceX96: 2n ** 96n, tick: 0, fee: fork.fee!, liquidity: 1_000n, blockNumber: 9n, band }]));
    await p.publishV3(createV3Stream({ chain: "ETH", reorgDepth: 4, initial: { cursor: chain[9]!, states } }), timed(9));
    for (const fork of forks) {
      expect(await pool<WireV3Pool>("v3", fork.poolId)).toMatchObject({
        family: "v3", protocol: fork.protocol, factory: fork.sourceAddress, fee: fork.fee, tickSpacing: fork.tickSpacing,
      });
    }
    expect(new Set(forks.map(({ sourceAddress }) => sourceAddress)).size).toBe(3);
    expect(await head("v3")).toMatchObject({ stream: "v3", pools: 3 });
  });

  it("takes a Slipstream pool from its creation log to its record: held back until its fee is read, published at a fee of zero, rewritten when the fee moves", async () => {
    const deployment = findDiscoveryDeployment("BASE", "v3", "aerodrome", AERODROME_SLIPSTREAM_BASE_3.factory);
    const factory = deployment.target.sourceAddress;
    const { record: created } = decodeCreationLog(deployment, { ...log(chain[9]!), address: factory, blockNumber: 75_995_608n, ...SLIPSTREAM_CREATED_3 });
    expect(created).toMatchObject({ chain: "BASE", family: "v3", protocol: "aerodrome", sourceAddress: factory, fee: null, tickSpacing: 150, createdBlock: 75_995_608n });
    const id = created.poolId as PoolId;

    const db = registryDb([created]);
    const rows = listPoolsByTokens(db, { chain: "BASE", family: "v3" }, [created.token0, created.token1]);
    const eligible = selectV3Eligible(rows, whitelist([[created.token0, "hub"], [created.token1, "target"]]), "BASE");
    expect([...eligible.keys()]).toEqual([id]);

    const rpc = chainHarness(branch(1));
    let answer: number | "revert" = "revert";
    rpc.onMulticall((query) => query.contracts.map(({ functionName }) => {
      if (functionName === "swapFeeModule") return { status: "success", result: AERODROME_SLIPSTREAM_BASE_3.feeModule };
      if (functionName === "defaultScalingFactor") return { status: "success", result: 0n };
      if (functionName === "dynamicFeeConfig") return { status: "success", result: [420, 2_000, 0n, false, 0] };
      return answer === "revert" ? { status: "failure", error: new Error("reverted") } : { status: "success", result: answer };
    }));
    const fees = new V3PoolFees({ pool: rpc.pool, config: { chain: "BASE", multicall3: rpc.config.multicall3, blockTimeMs: 200 }, log: quiet });
    const readFees = (block: bigint) => fees.update([id], () => rows, { number: block, hash: chain[9]!.hash });

    const band = { lower: -300, upper: 300, sorted: [-150, 150], ticks: new Map([
      [-150, { liquidityGross: 1_000n, liquidityNet: 1_000n }], [150, { liquidityGross: 1_000n, liquidityNet: -1_000n }]]) };
    const state: V3TrackedState = { sqrtPriceX96: 2n ** 96n, tick: 0, fee: eligible.get(id)!.fee, liquidity: 1_000n, blockNumber: 9n, band };
    const stream = createV3Stream({ chain: "BASE", reorgDepth: 4, initial: { cursor: chain[9]!, states: new Map([[id, state]]) } });
    const p = publisher([], { chain: "BASE", db, tokens: new Map([[created.token0, metadata(18, "A")], [created.token1, metadata(6, "B")]]) });
    const published = async () => parsePool(await redis.get(poolKey("BASE", "v3", id))) as WireV3Pool | null;

    await readFees(1_000n);
    expect(await p.publishV3(stream, timed(9), fees)).toEqual({ kind: "published", records: 0, removed: 0 });
    expect(await published()).toBeNull();

    // the fee module's 420 is its mark for a pool that charges nothing, which `fee()` answers as 0. Base makes 300 blocks a minute.
    answer = 0;
    await readFees(1_300n);
    expect(await p.publishV3(stream, timed(9), fees)).toEqual({ kind: "published", records: 1, removed: 0 });
    expect(await published()).toMatchObject({ chain: "BASE", family: "v3", protocol: "aerodrome", factory, fee: 0, tickSpacing: 150, liquidity: "1000" });

    answer = 131;
    await readFees(1_600n);
    expect(await p.publishV3(stream, timed(9), fees)).toEqual({ kind: "published", records: 1, removed: 0 });
    expect(await published()).toMatchObject({ fee: 131, tickSpacing: 150 });

    // a pool that loses its fee (a failed read, or a fork that withholds it) leaves Redis, at a head that stands still too
    answer = "revert";
    await readFees(1_900n);
    expect(fees.get(id)).toBeUndefined();
    expect(await p.publishV3(stream, timed(9), fees)).toEqual({ kind: "published", records: 0, removed: 1 });
    expect(await published()).toBeNull();
  });

  it("leaves out a v3 pool without liquidity, without a band, or with a state seen to be wrong, until liquidity arrives", async () => {
    const pools = [v3Pool(WETH!, USDC!), v3Pool(WETH!, token(3)), v3Pool(USDC!, token(3)), v3Pool(WETH!, token(4))];
    const p = publisher(pools);
    const emptyBand = { lower: -120, upper: 120, sorted: [], ticks: new Map() };
    const base: V3TrackedState = { sqrtPriceX96: 2n ** 96n, tick: 0, fee: 3_000, liquidity: 0n, blockNumber: 9n, band: emptyBand };
    const stream = createV3Stream({ chain: "ETH", reorgDepth: 4, initial: { cursor: chain[9]!, states: new Map<PoolId, V3TrackedState>([
      [pools[0]!.poolId, base],
      [pools[1]!.poolId, { ...base, liquidity: 5n, band: undefined }],
      [pools[2]!.poolId, { ...base, liquidity: 5n, inconsistent: true }],
      // nothing in range, but a position further up its band
      [pools[3]!.poolId, { ...base, band: { ...emptyBand, sorted: [60], ticks: new Map([[60, { liquidityGross: 5n, liquidityNet: 5n }]]) } }],
    ]) } });
    await p.publishV3(stream, timed(9));
    expect(await redis.pools("ETH", "v3")).toEqual([pools[3]!.poolId]);
    const swapped = swapEvent({ sqrtPriceX96: getSqrtRatioAtTick(1), tick: 1, liquidity: 9n });
    apply(stream, 10, [{ ...log(chain[10]!), address: pools[0]!.poolId, data: swapped.data, topics: swapped.topics as StateLog["topics"] }]);
    await p.publishV3(stream, timed(10));
    expect(await pool<WireV3Pool>("v3", pools[0]!.poolId)).toMatchObject({ liquidity: "9", tick: 1, block: 10 });
  });

  it("leaves out a pair of a protocol whose fee it does not know, and a pool the registry does not hold", async () => {
    const strange = v2Pair(WETH!, token(5), "aerodrome");
    const p = publisher([A, strange]);
    await p.publishV2(v2Stream([[A.poolId, reserves(1n)], [strange.poolId, reserves(1n)], [toHex(0xdead, { size: 20 }), reserves(1n)]]), timed(9));
    expect(await redis.pools("ETH", "v2")).toEqual([A.poolId]);
  });

  it("counts the pools it leaves out by the first reason that stops each, which with those it publishes add up to the stream's pools", async () => {
    const aerodrome = v2Pair(USDC!, token(7), "aerodrome");
    const late = v2Pair(WETH!, token(6));
    const known = new Map([...allTokens].filter(([address]) => address !== token(6)));
    const fees = new Map<PoolId, FactoryFee>();
    const p = publisher([A, B, C, aerodrome, late], { tokens: known });
    const stream = v2Stream([
      [A.poolId, reserves(10n)], [B.poolId, reserves(20n)], [C.poolId, reserves(0n)],
      [aerodrome.poolId, reserves(30n)], [late.poolId, reserves(40n)], [toHex(0xdead, { size: 20 }), reserves(50n)],
    ]);
    stream.markResyncing([B.poolId]);
    await p.publishV2(stream, timed(9), fees);
    const [first] = p.status().streams;
    expect(first).toEqual({ stream: "v2", pools: 1, block: 9n, leftOut: { resyncing: 1, unpriceable: 1, noFacts: 1, noDecimals: 1, incomplete: 1 } });
    expect(first!.pools + Object.values(first!.leftOut).reduce((sum, count) => sum + count, 0)).toBe(stream.statuses().size);

    known.set(token(6), metadata(18, "LATE"));
    stream.admit([[B.poolId, reserves(21n)]], chain[9]!);
    stream.evict([C.poolId]);
    await p.publishV2(stream, timed(9), fees);
    const [second] = p.status().streams;
    expect(second).toEqual({ stream: "v2", pools: 3, block: 9n, leftOut: { resyncing: 0, unpriceable: 0, noFacts: 1, noDecimals: 0, incomplete: 1 } });
    expect(second!.pools + Object.values(second!.leftOut).reduce((sum, count) => sum + count, 0)).toBe(stream.statuses().size);
  });

  it("takes a pool's facts from the tip until the registry holds it, and keeps them once the tip lets it go", async () => {
    const held: RegistryRecord[] = [B];
    const p = publisher([A], { tip: { pools: (family) => held.filter((record) => record.family === family) } });
    const stream = v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n, 40n)]]);
    await p.publishV2(stream, timed(9));
    expect((await redis.pools("ETH", "v2")).sort()).toEqual([A.poolId, B.poolId].sort());
    expect(await pool<WireV2Pool>("v2", B.poolId)).toMatchObject({ protocol: "uniswap", factory: FACTORY, reserve0: "30", reserve1: "40" });
    held.pop();
    apply(stream, 10, [syncLog(chain[10]!, B.poolId, 5n, 6n)]);
    await p.publishV2(stream, timed(10));
    expect(await pool<WireV2Pool>("v2", B.poolId)).toMatchObject({ reserve0: "5", reserve1: "6", block: 10 });
  });

  it("publishes a pool whose facts it learns later, though its state has not changed", async () => {
    const held: RegistryRecord[] = [];
    const p = publisher([A], { tip: { pools: (family) => held.filter((record) => record.family === family) } });
    const stream = v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n)]]);
    await p.publishV2(stream, timed(9));
    expect(await redis.pools("ETH", "v2")).toEqual([A.poolId]);
    held.push(B);
    await p.publishV2(stream, timed(9));
    expect((await redis.pools("ETH", "v2")).sort()).toEqual([A.poolId, B.poolId].sort());
  });

  it("clears what an earlier run left, and never repeats an epoch", async () => {
    const first = publisher([A, B], { now: () => 9_000 });
    await first.publishV2(v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n)]]), timed(9));
    await redis.ask("SET", "dex:v3:pool:BASE:v2:0x01", "another chain's");
    // a run that crashed leaves its heads until they expire
    await redis.ask("SET", headKey("ETH", "v3"), "left");
    // the clock went back between the runs
    const second = publisher([B], { now: () => 4_000 });
    await second.publishV2(v2Stream([[B.poolId, reserves(30n)]]), timed(9));
    expect(await redis.pools("ETH", "v2")).toEqual([B.poolId]);
    expect(await redis.get(headKey("ETH", "v3"))).toBeNull();
    expect(parseEpoch(await redis.get(epochKey("ETH")))?.epoch).toBe(9_001);
    expect(await redis.get("dex:v3:pool:BASE:v2:0x01")).toBe("another chain's");
    expect((await redis.changes("ETH")).slice(-2)).toMatchObject([{ kind: "reset", epoch: 9_001, seq: 0 }, { kind: "step", epoch: 9_001, seq: 1 }]);
  });

  it("gives up for good when another publisher takes the chain over, and leaves that one's data alone", async () => {
    const first = publisher([A]);
    const stream = v2Stream([[A.poolId, reserves(10n)]]);
    await first.publishV2(stream, timed(9));
    const second = publisher([A]);
    await second.publishV2(v2Stream([[A.poolId, reserves(77n)]]), timed(9));
    apply(stream, 10, [syncLog(chain[10]!, A.poolId, 1n, 1n)]);
    expect(await first.publishV2(stream, timed(10))).toMatchObject({ kind: "failed" });
    expect(await first.publishV2(stream, timed(10))).toEqual({ kind: "paused" });
    await first.close();
    expect(first.status().superseded).toBe(true);
    expect(await pool<WireV2Pool>("v2", A.poolId)).toMatchObject({ reserve0: "77" });
    expect(await head("v2")).not.toBeNull();
  });

  it("withdraws its heads on a clean stop and keeps the records", async () => {
    const p = publisher([A]);
    await p.publishV2(v2Stream([[A.poolId, reserves(10n)]]), timed(9));
    await p.close();
    expect(await head("v2")).toBeNull();
    expect(await redis.pools("ETH", "v2")).toEqual([A.poolId]);
  });

  it("writes a large first publish in several transactions, with the head in the last", async () => {
    const many = Array.from({ length: 1_200 }, (_, n) => ({ ...A, poolId: toHex(0x1000 + n, { size: 20 }) }));
    const p = publisher(many);
    expect(await p.publishV2(v2Stream(many.map(({ poolId }) => [poolId, reserves(5n)])), timed(9))).toEqual({ kind: "published", records: 1_200, removed: 0 });
    expect((await redis.pools("ETH", "v2")).length).toBe(1_200);
    const steps = (await redis.changes("ETH")).filter((change) => change.kind === "step");
    expect(steps.map(({ seq, changed }) => [seq, changed.length])).toEqual([[1, 500], [2, 500], [3, 200]]);
    expect(await head("v2")).toMatchObject({ pools: 1_200 });

    // written again, as after a snapshot: no head vouches for records of two blocks
    const commands = await redis.commandsDuring(() => p.publishV2(v2Stream(many.map(({ poolId }) => [poolId, reserves(6n, 6n, 12n)]), 12), timed(12)));
    const writes = commands.filter((command) => /^(MULTI|EXEC|MSET|UNLINK|XADD|SET)/.test(command)).map((command) => command.startsWith("MSET") ? "MSET" : command);
    const entry = "XADD dex:v3:changes:ETH";
    expect(writes).toEqual([
      "MULTI", "UNLINK dex:v3:head:ETH:v2", "MSET", entry, "EXEC",
      "MULTI", "MSET", entry, "EXEC",
      "MULTI", "MSET", entry, "SET dex:v3:head:ETH:v2", "EXEC",
    ]);
  });

  it("writes a step's records, its entry and its head as one transaction", async () => {
    const p = publisher([A, B]);
    const stream = v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n)]]);
    await p.publishV2(stream, timed(9));
    stream.evict([B.poolId]);
    apply(stream, 10, [syncLog(chain[10]!, A.poolId, 11n, 11n)]);
    expect(await redis.commandsDuring(() => p.publishV2(stream, timed(10)))).toEqual(expect.arrayContaining([
      "WATCH dex:v3:epoch:ETH", "GET dex:v3:epoch:ETH", "MULTI", `MSET ${poolKey("ETH", "v2", A.poolId)}`,
      `UNLINK ${poolKey("ETH", "v2", B.poolId)}`, "XADD dex:v3:changes:ETH", "SET dex:v3:head:ETH:v2", "EXEC",
    ]));
  });

  it("leaves the heads of a publisher it has not noticed taking over", async () => {
    const first = publisher([A]);
    await first.publishV2(v2Stream([[A.poolId, reserves(10n)]]), timed(9));
    await publisher([A]).publishV2(v2Stream([[A.poolId, reserves(77n)]]), timed(9));
    await first.close();
    expect(await head("v2")).not.toBeNull();
  });

  it("contains an error of its own, and writes everything again after it", async () => {
    let broken = false;
    const tokens = { get: (address: Address) => { if (broken) throw new Error("bug"); return allTokens.get(address); } };
    const p = publisher([A, B], { tokens });
    const stream = v2Stream([[A.poolId, reserves(10n)]]);
    await p.publishV2(stream, timed(9));
    broken = true;
    stream.admit([[B.poolId, reserves(30n)]], chain[9]!);
    expect(await p.publishV2(stream, timed(9))).toMatchObject({ kind: "failed" });
    broken = false;
    expect(await p.publishV2(stream, timed(9))).toEqual({ kind: "published", records: 2, removed: 0 });
    expect(p.status()).toMatchObject({ failures: 1, streams: [{ stream: "v2", pools: 2, block: 9n }] });
  });

  it("writes the token table it holds with its marker, in one transaction before the epoch's first head", async () => {
    const p = publisher([A], { now: () => 5_000 });
    p.holdTokenTable(listed());
    const commands = await redis.commandsDuring(() => p.publishV2(v2Stream([[A.poolId, reserves(10n)]]), timed(9)));
    const writes = commands.filter((command) => /^(MULTI|EXEC|SET|MSET)/.test(command) && command !== `SET ${epochKey("ETH")}`);
    expect(writes.map((command) => command.startsWith("MSET") ? "MSET" : command)).toEqual([
      "MULTI", "SET dex:v3:tokens:ETH", "SET dex:v3:tokens-rev:ETH", "EXEC",
      "MULTI", "MSET", "SET dex:v3:head:ETH:v2", "EXEC",
    ]);
    expect(await tableRev()).toEqual({ v: 1, epoch: 5_000, rev: 1 });
    expect(await tokenTable()).toEqual({ v: 1, epoch: 5_000, rev: 1, tokens: [
      { address: zeroAddress, role: "hub", stablecoin: false, aliasOf: WETH! },
      { address: WETH!, role: "hub", stablecoin: false, aliasOf: null },
      { address: USDC!, role: "hub", stablecoin: true, aliasOf: null },
      { address: TGT!, role: "target", stablecoin: false, aliasOf: null },
      { address: DAI!, role: "connector", stablecoin: false, aliasOf: null },
    ] });
    expect(p.status().tokens).toEqual({ rev: 1, count: 5 });
  });

  it("writes the table again only when the whitelist changed, a stablecoin flag included", async () => {
    const p = publisher([A]);
    const stream = v2Stream([[A.poolId, reserves(10n)]]);
    p.holdTokenTable(listed());
    await p.publishV2(stream, timed(9));
    p.holdTokenTable(listed());
    expect(await redis.commandsDuring(() => p.publishV2(stream, timed(9)))).not.toContain(`SET ${tokensKey("ETH")}`);

    // the whitelist's own change signal compares roles only
    const flipped = listed();
    delete flipped.tokens.get(USDC!)!.stablecoin;
    p.holdTokenTable(flipped);
    await p.publishV2(stream, timed(9));
    expect(await tableRev()).toMatchObject({ rev: 2 });
    expect((await tokenTable())!.tokens.find(({ address }) => address === USDC)).toMatchObject({ stablecoin: false });

    const changed = listed();
    changed.tokens.get(TGT!)!.role = "connector";
    changed.tokens.delete(DAI!);
    p.holdTokenTable(changed);
    await p.publishV2(stream, timed(9));
    expect((await tokenTable())!.rev).toBe(3);
    expect((await tokenTable())!.tokens.map(({ address, role }) => [address, role])).toEqual([[zeroAddress, "hub"], [WETH, "hub"], [USDC, "hub"], [TGT, "connector"]]);
  });

  it("clears an earlier epoch's table, writes none while it holds none, and leaves its own on a clean stop", async () => {
    const first = publisher([A], { now: () => 9_000 });
    first.holdTokenTable(listed());
    await first.publishV2(v2Stream([[A.poolId, reserves(10n)]]), timed(9));
    const second = publisher([A], { now: () => 9_500 });
    const stream = v2Stream([[A.poolId, reserves(10n)]]);
    await second.publishV2(stream, timed(9));
    expect(await redis.get(tokensKey("ETH"))).toBeNull();
    expect(await redis.get(tokensRevKey("ETH"))).toBeNull();
    second.holdTokenTable(listed());
    await second.publishV2(stream, timed(9));
    expect(await tableRev()).toEqual({ v: 1, epoch: 9_500, rev: 1 });
    await second.close();
    expect(await tableRev()).toEqual({ v: 1, epoch: 9_500, rev: 1 });
    expect(await tokenTable()).not.toBeNull();
  });

  it("writes the table it holds again under the new epoch it starts after an error", async () => {
    const p = publisher([A]);
    const stream = v2Stream([[A.poolId, reserves(10n)]]);
    p.holdTokenTable(listed());
    await p.publishV2(stream, timed(9));
    await redis.ask("FLUSHALL");
    expect(await p.publishV2(stream, timed(9))).toMatchObject({ kind: "failed" });
    expect(await p.publishV2(stream, timed(9))).toEqual({ kind: "published", records: 1, removed: 0 });
    expect(await tableRev()).toEqual({ v: 1, epoch: p.status().epoch!, rev: 1 });
    expect((await tokenTable())!.tokens).toHaveLength(5);
  });

  it("waits between two tries", async () => {
    let now = 1_000;
    const p = publisher([A], { url: "redis://127.0.0.1:1", retryMs: 10_000, now: () => now });
    const stream = v2Stream([[A.poolId, reserves(10n)]]);
    expect(await p.publishV2(stream, timed(9))).toMatchObject({ kind: "failed" });
    now = 10_999;
    expect(await p.publishV2(stream, timed(9))).toEqual({ kind: "paused" });
    now = 11_000;
    expect(await p.publishV2(stream, timed(9))).toMatchObject({ kind: "failed" });
    expect(p.status()).toMatchObject({ failures: 2 });
  });
});

maybe("Redis publisher against a failing Redis", () => {
  const redis = new TestRedis();
  beforeAll(() => redis.start());
  afterAll(() => redis.stop());

  it("goes on when Redis dies, and holds everything again under a new epoch when it is back", async () => {
    const p = new RedisPublisher({ url: redis.url, chain: "ETH", db: registryDb([A, B]), tokens: allTokens, log: quiet, retryMs: 0 });
    try {
      const stream = v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n)]]);
      await p.publishV2(stream, timed(9));
      const before = p.status().epoch!;
      await redis.kill();
      apply(stream, 10, [syncLog(chain[10]!, A.poolId, 11n, 11n)]);
      expect(await p.publishV2(stream, timed(10))).toMatchObject({ kind: "failed" });
      expect(await p.publishV2(stream, timed(10))).toMatchObject({ kind: "failed" });
      await redis.start();
      expect(await p.publishV2(stream, timed(10))).toEqual({ kind: "published", records: 2, removed: 0 });
      expect(await redis.pools("ETH", "v2")).toEqual([A.poolId, B.poolId].sort());
      expect(p.status().epoch).toBeGreaterThan(before);
      expect((await redis.changes("ETH"))[0]).toMatchObject({ kind: "reset", seq: 0 });
    } finally { await p.close(); }
  });

  it("starts a new epoch when Redis lost its data without closing the connection", async () => {
    const p = new RedisPublisher({ url: redis.url, chain: "ETH", db: registryDb([A]), tokens: allTokens, log: quiet, retryMs: 0 });
    try {
      const stream = v2Stream([[A.poolId, reserves(10n)]]);
      await p.publishV2(stream, timed(9));
      await redis.ask("FLUSHALL");
      expect(await p.publishV2(stream, timed(9))).toMatchObject({ kind: "failed" });
      expect(await p.publishV2(stream, timed(9))).toEqual({ kind: "published", records: 1, removed: 0 });
      expect(p.status().superseded).toBe(false);
    } finally { await p.close(); }
  });

  it("does not wait for a Redis that stopped answering", async () => {
    const p = new RedisPublisher({ url: redis.url, chain: "ETH", db: registryDb([A]), tokens: allTokens, log: quiet, retryMs: 0, commandTimeoutMs: 200 });
    try {
      const stream = v2Stream([[A.poolId, reserves(10n)]]);
      await p.publishV2(stream, timed(9));
      await redis.pause();
      const began = performance.now();
      expect(await p.publishV2(stream, timed(9))).toMatchObject({ kind: "failed" });
      expect(performance.now() - began).toBeLessThan(1_000);
      redis.resume();
      expect(await p.publishV2(stream, timed(9))).toEqual({ kind: "published", records: 1, removed: 0 });
    } finally { await p.close(); }
  });

  it("keeps its epoch when the process is busy past the command limit while a write is in flight", async () => {
    const p = new RedisPublisher({ url: redis.url, chain: "ETH", db: registryDb([A]), tokens: allTokens, log: quiet, retryMs: 0, commandTimeoutMs: 150 });
    try {
      const stream = v2Stream([[A.poolId, reserves(10n)]]);
      await p.publishV2(stream, timed(9));
      const before = p.status();
      for (const number of [10, 11, 12]) {
        apply(stream, number, [syncLog(chain[number]!, A.poolId, BigInt(number), BigInt(number))]);
        const publishing = p.publishV2(stream, timed(number));
        // no turn of the loop in between: the write's first commands are handed to the client and nothing is read yet
        for (let turn = 0; turn < 50; turn++) await Promise.resolve();
        const until = performance.now() + 300;
        while (performance.now() < until) { /* as a checkpoint save */ }
        expect(await publishing).toEqual({ kind: "published", records: 1, removed: 0 });
      }
      expect(p.status()).toMatchObject({ epoch: before.epoch, failures: before.failures });
    } finally { await p.close(); }
  });

  it("serializes concurrent publish calls across families on its single connection without interleaving MULTI/EXEC", async () => {
    const p3 = v3Pool(WETH!, USDC!);
    const p4 = v4Pool(WETH!, USDC!);
    const p = new RedisPublisher({ url: redis.url, chain: "ETH", db: registryDb([A, p3, p4]), tokens: allTokens, log: quiet });
    try {
      const s2 = v2Stream([[A.poolId, reserves(10n)]]);
      const band = { lower: -120, upper: 120, ticks: new Map([[0, { liquidityGross: 10n, liquidityNet: 10n }]]), sorted: [0] };
      const s3 = createV3Stream({
        chain: "ETH", reorgDepth: 4,
        initial: { cursor: chain[9]!, states: new Map([[p3.poolId, { sqrtPriceX96: getSqrtRatioAtTick(0), tick: 0, fee: 3000, liquidity: 10n, blockNumber: 9n, band }]]) },
      });
      const s4 = createV4Stream({
        chain: "ETH", poolManager: MANAGER, reorgDepth: 4,
        initial: { cursor: chain[9]!, states: new Map([[p4.poolId, { sqrtPriceX96: getSqrtRatioAtTick(0), tick: 0, lpFee: 3000, protocolFee: 0, liquidity: 10n, blockNumber: 9n, band }]]) },
      });

      const results = await Promise.all([
        p.publishV2(s2, timed(9)),
        p.publishV3(s3, timed(9)),
        p.publishV4(s4, timed(9)),
      ]);
      expect(results).toEqual([
        { kind: "published", records: 1, removed: 0 },
        { kind: "published", records: 1, removed: 0 },
        { kind: "published", records: 1, removed: 0 },
      ]);
      expect(p.status().failures).toBe(0);
      expect(p.status().superseded).toBe(false);
      const changes = (await redis.changes("ETH")).filter((c) => c.epoch === p.status().epoch);
      expect(changes.map((c) => c.seq)).toEqual([0, 1, 2, 3]);
    } finally { await p.close(); }
  });

  it("skips Redis writes when skipIfUnchanged is set and nothing changed, but emits a delta when state mutates at the same head", async () => {
    const p = new RedisPublisher({ url: redis.url, chain: "ETH", db: registryDb([A, B]), tokens: allTokens, log: quiet });
    try {
      const stream = v2Stream([[A.poolId, reserves(10n)]]);
      await p.publishV2(stream, timed(9));

      // Same head, zero state changes -> skipIfUnchanged issues 0 publisher Redis commands
      const noopCommands = await redis.commandsDuring(async () => {
        const result = await p.publishV2(stream, timed(9), undefined, { skipIfUnchanged: true });
        expect(result).toEqual({ kind: "published", records: 0, removed: 0 });
      });
      expect(noopCommands.filter((c) => /^(WATCH|GET|MULTI|EXEC|MSET|UNLINK|XADD|SET)/.test(c))).toEqual([]);

      // Same head, new pool admitted after early publish -> emits delta write
      stream.admit(new Map([[B.poolId, reserves(30n, 40n)]]), chain[9]!);
      const deltaCommands = await redis.commandsDuring(async () => {
        const result = await p.publishV2(stream, timed(9), undefined, { skipIfUnchanged: true });
        expect(result).toEqual({ kind: "published", records: 1, removed: 0 });
      });
      expect(deltaCommands).toEqual(expect.arrayContaining([
        `MSET ${poolKey("ETH", "v2", B.poolId)}`,
        "XADD dex:v3:changes:ETH",
        "SET dex:v3:head:ETH:v2",
      ]));
      expect((await redis.pools("ETH", "v2")).sort()).toEqual([A.poolId, B.poolId].sort());
    } finally { await p.close(); }
  });
});
