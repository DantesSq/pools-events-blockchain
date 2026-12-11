import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RedisClient } from "bun";
import { toHex, zeroAddress, type Address } from "viem";
import { getAmountOut } from "@/pools/v2/core/cpmm-math";
import { walkExactInput as walkV3 } from "@/pools/v3/core/tick-walk";
import { walkExactInput as walkV4 } from "@/pools/v4/core/tick-walk";
import { discoveryDeployments } from "@/tracker/discovery/targets";
import type { RegistryRecord } from "@/tracker/discovery/types";
import type { BlockHeader } from "@/tracker/logs/types";
import { branch } from "@/tracker/state/__tests__/fixtures/chain";
import type { StateLog } from "@/tracker/state/stream";
import type { PoolId } from "@/tracker/state/undo-journal";
import type { TokenMetadata } from "@/tracker/tokens";
import { createV2Stream, type V2TrackedState } from "@/tracker/v2/state";
import { record, registryDb, syncLog, token, USDC, WETH, whitelist } from "@/tracker/v2/__tests__/fixtures/pairs";
import { createV3Stream, type V3TrackedState } from "@/tracker/v3/state";
import { v3Pool } from "@/tracker/v3/__tests__/fixtures/registry";
import { createV4Stream, type V4TrackedState } from "@/tracker/v4/state";
import { MANAGER, v4Pool } from "@/tracker/v4/__tests__/fixtures/registry";
import { REDIS_SERVER, TestRedis } from "../__fixtures__/test-redis";
import { DexV3Replica, streamEntries, type ReloadReason } from "../client/replica";
import { quoteExactInput } from "../client/quote";
import { HEAD_TTL_MS, changesKey, tokensKey, tokensRevKey, type WireV2Pool, type WireV3Pool, type WireV4Pool } from "../contract";
import { RedisPublisher } from "../publisher";

const quiet = { info() {}, warn() {}, error() {} };
const chain = branch(14);
const timed = (number: number): BlockHeader => ({ ...chain[number]!, timestamp: 1_700_000_000n + BigInt(number) * 12n });
const FACTORY = discoveryDeployments("ETH").find(({ target }) => target.family === "v2" && target.protocol === "uniswap")!.target.sourceAddress;
const v2Pair = (a: Address, b: Address): RegistryRecord => ({ ...record(a, b), sourceAddress: FACTORY, protocol: "uniswap" });
const [A, B, C] = [v2Pair(WETH!, USDC!), v2Pair(WETH!, token(3)), v2Pair(USDC!, token(3))];
const reserves = (reserve0: bigint, reserve1 = reserve0, blockNumber = 9n): V2TrackedState => ({ reserve0, reserve1, blockNumber });
const allTokens = new Map<Address, TokenMetadata>(Array.from({ length: 200 }, (_, n) => [token(n), { decimals: 18, symbol: `T${n}` }] as const));

function v2Stream(states: [PoolId, V2TrackedState][], cursor = 9) {
  return createV2Stream({ chain: "ETH", reorgDepth: 4, initial: { cursor: chain[cursor]!, states: new Map(states) } });
}

function apply(stream: ReturnType<typeof v2Stream>, number: number, logs: StateLog[]) {
  const header = chain[number]!;
  stream.applyPage({ from: header.number, to: header.number, logs }, header, [header]);
}

/** A replica's pools and token table as plain data, to compare two replicas whatever order they were read in. */
function contents(replica: DexV3Replica) {
  return {
    pools: Object.fromEntries(replica.streamIds().map((stream) => [stream, Object.fromEntries(replica.pools(stream))])),
    tokens: Object.fromEntries(replica.tokens()),
  };
}

/** Updates until nothing is left to apply; the reasons it read everything again, in order. */
async function follow(replica: DexV3Replica): Promise<ReloadReason[]> {
  const reloads: ReloadReason[] = [];
  while (true) {
    const { applied, reloaded } = await replica.update();
    if (reloaded) reloads.push(reloaded);
    else if (applied === 0) return reloads;
  }
}

const redis = new TestRedis();
const publishers: RedisPublisher[] = [];
const clients: RedisClient[] = [];

function publisher(records: readonly RegistryRecord[]) {
  const made = new RedisPublisher({ url: redis.url, chain: "ETH", db: registryDb(records), tokens: allTokens, log: quiet, retryMs: 0 });
  publishers.push(made);
  return made;
}

async function replica(now?: () => number) {
  const client = new RedisClient(redis.url, { autoReconnect: false, maxRetries: 0, enableOfflineQueue: false });
  await client.connect();
  clients.push(client);
  return new DexV3Replica((command, args) => client.send(command, args), "ETH", { blockMs: 20, now });
}

/** What a reader that starts now reads. */
async function fresh() {
  const made = await replica();
  await made.load();
  return contents(made);
}

const maybe = REDIS_SERVER ? describe : describe.skip;

maybe("dex:v3 replica", () => {
  beforeAll(() => redis.start());
  afterEach(async () => {
    for (const made of publishers.splice(0)) await made.close();
    for (const client of clients.splice(0)) client.close();
    await redis.ask("FLUSHALL");
  });
  afterAll(() => redis.stop());

  it("reads what the publisher wrote, follows its steps, and ends equal to a reader that starts now", async () => {
    const p = publisher([A, B, C]);
    const stream = v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n)], [C.poolId, reserves(0n)]]);
    p.holdTokenTable(whitelist([[WETH!, "hub"], [USDC!, "hub"], [token(3), "target"]]));
    await p.publishV2(stream, timed(9));
    const r = await replica();
    expect(await follow(r)).toEqual(["start"]);
    expect([...r.pools("v2").keys()].sort()).toEqual([A.poolId, B.poolId].sort());
    expect(r.usable("v2")).toBe(true);
    expect(r.tokens().get(token(3))).toEqual({ address: token(3), role: "target", stablecoin: false, aliasOf: null });
    expect(r.tokens().get(zeroAddress)).toMatchObject({ role: "hub", aliasOf: WETH });

    stream.evict([A.poolId]);
    apply(stream, 10, [syncLog(chain[10]!, B.poolId, 31n, 41n), syncLog(chain[10]!, C.poolId, 7n, 8n, 1)]);
    p.holdTokenTable(whitelist([[WETH!, "hub"], [USDC!, "hub"], [token(3), "connector"]]));
    await p.publishV2(stream, timed(10));
    apply(stream, 11, [syncLog(chain[11]!, C.poolId, 9n, 9n)]);
    await p.publishV2(stream, timed(11));
    expect(await follow(r)).toEqual([]);
    expect(r.stats).toMatchObject({ loads: 1, entries: 2, reloads: {} });
    expect(contents(r)).toEqual(await fresh());
    expect(r.pools("v2").get(C.poolId)).toMatchObject({ reserve0: "9", block: 11 });
    expect(r.pools("v2").size).toBe(r.head("v2")!.pools);
    expect(r.stepBlock("v2")).toBe(11);
    expect(r.epoch).toBe(p.status().epoch);
    expect(r.tokens().get(token(3))).toMatchObject({ role: "connector" });
  });

  it("reads a new token table by its marker alone, and takes one it cannot read or of another epoch for none", async () => {
    const first = publisher([A]);
    const stream = v2Stream([[A.poolId, reserves(10n)]]);
    const listed = whitelist([[WETH!, "hub"], [USDC!, "hub"]]);
    first.holdTokenTable(listed);
    await first.publishV2(stream, timed(9));
    const r = await replica();
    await follow(r);
    expect(r.tokens().get(USDC!)).toMatchObject({ stablecoin: false });
    const seen = r.tokens();
    await first.publishV2(stream, timed(9));
    await follow(r);
    expect(r.tokens()).toBe(seen);
    // the stream stands still: no entry is written, only the table and its marker
    listed.tokens.get(USDC!)!.stablecoin = true;
    first.holdTokenTable(listed);
    await first.publishV2(stream, timed(9));
    expect(await follow(r)).toEqual([]);
    expect(r.tokens()).not.toBe(seen);
    expect(r.tokens().get(USDC!)).toMatchObject({ stablecoin: true });

    const [table, marker] = [await redis.get(tokensKey("ETH")), await redis.get(tokensRevKey("ETH"))];
    await redis.ask("SET", tokensKey("ETH"), "{");
    await redis.ask("SET", tokensRevKey("ETH"), JSON.stringify({ v: 1, epoch: r.epoch, rev: 9 }));
    await follow(r);
    await follow(r);
    expect(r.stats.unreadableRecords).toBe(1);
    expect(r.tokens().size).toBe(0);

    await publisher([A]).publishV2(v2Stream([[A.poolId, reserves(10n)]]), timed(9));
    await redis.ask("SET", tokensKey("ETH"), table!);
    await redis.ask("SET", tokensRevKey("ETH"), marker!);
    expect(await follow(r)).toEqual(["reset"]);
    expect(r.tokens().size).toBe(0);
    expect((await fresh()).tokens).toEqual({});
  });

  it("names the pools its applied steps changed or removed, by stream", async () => {
    const p = publisher([A, B, C]);
    const stream = v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n)], [C.poolId, reserves(5n)]]);
    await p.publishV2(stream, timed(9));
    const r = await replica();
    expect(await r.update()).toEqual({ applied: 0, reloaded: "start", changed: new Map() });
    expect((await r.update()).changed).toEqual(new Map());

    stream.evict([A.poolId]);
    apply(stream, 10, [syncLog(chain[10]!, B.poolId, 31n, 41n)]);
    await p.publishV2(stream, timed(10));
    apply(stream, 11, []);
    await p.publishV2(stream, timed(11));
    const { applied, changed } = await r.update();
    expect(applied).toBe(2);
    expect(changed).toEqual(new Map([["v2", new Set([B.poolId, A.poolId])]]));
    expect(r.pools("v2").has(A.poolId)).toBe(false);

    // a block that changed nothing still moves its stream
    apply(stream, 12, []);
    await p.publishV2(stream, timed(12));
    expect((await r.update()).changed).toEqual(new Map([["v2", new Set()]]));
  });

  it("follows a step written in several transactions", async () => {
    const many = Array.from({ length: 1_200 }, (_, n) => ({ ...A, poolId: toHex(0x1000 + n, { size: 20 }) }));
    const p = publisher(many);
    await p.publishV2(v2Stream([[many[0]!.poolId, reserves(5n)]]), timed(9));
    const r = await replica();
    await follow(r);
    await p.publishV2(v2Stream(many.map(({ poolId }) => [poolId, reserves(6n, 6n, 12n)]), 12), timed(12));
    expect(await follow(r)).toEqual([]);
    expect(r.stats.entries).toBe(3);
    expect(r.pools("v2").size).toBe(1_200);
    expect(r.head("v2")).toMatchObject({ block: 12, pools: 1_200 });
    expect(contents(r)).toEqual(await fresh());
  });

  it("reads everything again when another publisher takes over", async () => {
    const first = publisher([A, B]);
    await first.publishV2(v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n)]]), timed(9));
    const r = await replica();
    await follow(r);
    const second = publisher([A]);
    await second.publishV2(v2Stream([[A.poolId, reserves(77n)]]), timed(9));
    expect(await follow(r)).toEqual(["reset"]);
    expect(r.epoch).toBe(second.status().epoch);
    expect(contents(r)).toEqual(await fresh());
    expect(r.pools("v2").get(A.poolId)).toMatchObject({ reserve0: "77" });
  });

  it("reads everything again when it finds an entry missing, as a trimmed stream leaves it", async () => {
    const p = publisher([A, B]);
    const stream = v2Stream([[A.poolId, reserves(10n)], [B.poolId, reserves(30n)]]);
    await p.publishV2(stream, timed(9));
    const r = await replica();
    await follow(r);
    apply(stream, 10, [syncLog(chain[10]!, A.poolId, 11n, 11n)]);
    await p.publishV2(stream, timed(10));
    apply(stream, 11, [syncLog(chain[11]!, B.poolId, 33n, 33n)]);
    await p.publishV2(stream, timed(11));
    const entries = await redis.ask("XRANGE", changesKey("ETH"), "-", "+") as [string, string[]][];
    await redis.ask("XDEL", changesKey("ETH"), entries.at(-2)![0]);
    expect(await follow(r)).toEqual(["seq-gap"]);
    expect(contents(r)).toEqual(await fresh());
    expect(r.pools("v2").get(A.poolId)).toMatchObject({ reserve0: "11" });
  });

  it("uses a stream only while its head stands, names its epoch and has not expired", async () => {
    let now = Date.now();
    const p = publisher([A]);
    await p.publishV2(v2Stream([[A.poolId, reserves(10n)]]), timed(9));
    const r = await replica(() => now);
    await follow(r);
    expect(r.usable("v2")).toBe(true);
    // a replica that stopped reading must not trust the head it holds past the head's own expiry
    now = r.head("v2")!.publishedAt + HEAD_TTL_MS;
    expect(r.usable("v2")).toBe(false);
    now = Date.now();
    await p.close();
    await follow(r);
    expect(r.usable("v2")).toBe(false);
    // the records stay, as of the last head this replica read
    expect(r.head("v2")).toMatchObject({ block: 9 });
    expect(r.pools("v2").size).toBe(1);
    expect(r.usable("v3")).toBe(false);
  });

  it("starts empty before any publisher, and follows the first one from its reset", async () => {
    const r = await replica();
    expect(await follow(r)).toEqual(["start"]);
    expect(r.epoch).toBeUndefined();
    const p = publisher([A]);
    await p.publishV2(v2Stream([[A.poolId, reserves(10n)]]), timed(9));
    expect(await follow(r)).toEqual(["reset"]);
    expect([...r.pools("v2").keys()]).toEqual([A.poolId]);
  });

  it("quotes from a record exactly as the walk on the stream's own state", async () => {
    const [a, b] = [v3Pool(WETH!, USDC!, { fee: 500, tickSpacing: 10 }), v4Pool(WETH!, USDC!)];
    const p = publisher([A, a, b]);
    const net = 10n ** 17n;
    const band = { lower: -2_560, upper: 2_559, sorted: [-60, 60], ticks: new Map([
      [-60, { liquidityGross: net, liquidityNet: net }], [60, { liquidityGross: net, liquidityNet: -net }]]) };
    const sqrtPriceX96 = 2n ** 96n;
    const v3: V3TrackedState = { sqrtPriceX96, tick: 0, fee: 500, liquidity: 10n ** 18n, blockNumber: 9n, band };
    const v4: V4TrackedState = { sqrtPriceX96, tick: 0, protocolFee: 4_100, lpFee: 3_000, liquidity: 10n ** 18n, blockNumber: 9n, band };
    await p.publishV2(v2Stream([[A.poolId, reserves(10n ** 21n, 3n * 10n ** 24n)]]), timed(9));
    await p.publishV3(createV3Stream({ chain: "ETH", reorgDepth: 4, initial: { cursor: chain[9]!, states: new Map([[a.poolId, v3]]) } }), timed(9));
    await p.publishV4(createV4Stream({ chain: "ETH", poolManager: MANAGER, reorgDepth: 4, initial: { cursor: chain[9]!, states: new Map([[b.poolId, v4]]) } }), timed(9));
    const r = await replica();
    await follow(r);
    const pair = r.pools("v2").get(A.poolId) as WireV2Pool;
    const v3Record = r.pools("v3").get(a.poolId) as WireV3Pool;
    const v4Record = r.pools(`v4:${MANAGER}`).get(b.poolId) as WireV4Pool;
    const ticks = band.sorted.map((tick) => ({ tick, liquidityNet: band.ticks.get(tick)!.liquidityNet }));
    const window = { lower: band.lower, upper: band.upper };
    // 10^16 and 10^17 cross a tick into the empty space beyond it, which only the window lets a walk enter; 10^20 leaves the band
    for (const amountIn of [10n ** 16n, 10n ** 17n, 10n ** 20n]) {
      for (const zeroForOne of [true, false]) {
        const [tokenIn, v2In, v2Out] = zeroForOne ? [pair.token0.address, 10n ** 21n, 3n * 10n ** 24n] : [pair.token1.address, 3n * 10n ** 24n, 10n ** 21n];
        expect(quoteExactInput(pair, tokenIn, amountIn)).toEqual({ status: "ok", amountOut: getAmountOut(amountIn, v2In, v2Out, 30) });
        const params = { sqrtPriceX96, tick: 0, liquidity: 10n ** 18n, ticks, window, zeroForOne, amountIn };
        const walkedV3 = walkV3({ ...params, fee: 500, tickSpacing: 10 });
        const walkedV4 = walkV4({ ...params, lpFee: 3_000, protocolFee: 4_100, tickSpacing: 60 });
        const inV3 = zeroForOne ? v3Record.token0.address : v3Record.token1.address;
        const inV4 = zeroForOne ? v4Record.token0.address : v4Record.token1.address;
        expect(quoteExactInput(v3Record, inV3, amountIn)).toEqual(walkedV3.status === "ok" ? { status: "ok", amountOut: walkedV3.amountOut } : { status: "beyond-band" });
        expect(quoteExactInput(v4Record, inV4, amountIn)).toEqual(walkedV4.status === "ok" ? { status: "ok", amountOut: walkedV4.amountOut } : { status: "beyond-band" });
      }
    }
    expect(quoteExactInput(v3Record, v3Record.token0.address, 10n ** 17n).status).toBe("ok");
    expect(quoteExactInput(v3Record, v3Record.token0.address, 10n ** 20n).status).toBe("beyond-band");
    expect(() => quoteExactInput(pair, token(9), 1n)).toThrow("is not a token of pool");
  });
});

describe("dex:v3 client, without a Redis", () => {
  it("reads XREAD's entries as Bun, ioredis 6 over RESP3 and a client over RESP2 answer them, and refuses any other shape", () => {
    const entries: [string, string[]][] = [["1-0", ["d", "{}"]]];
    // as each answered a local Redis on 2026-12-12
    expect(streamEntries({ key: entries }, "key")).toEqual(entries);
    expect(streamEntries(["other", [], "key", entries], "key")).toEqual(entries);
    expect(streamEntries([["other", []], ["key", entries]], "key")).toEqual(entries);
    expect(streamEntries(null, "key")).toEqual([]);
    // taken for "nothing new", each of these would freeze the replica behind heads that still stand
    for (const reply of [["other", entries], [["other", entries]], { other: entries }, new Map([["key", entries]]), [], "OK", 1]) {
      expect(() => streamEntries(reply, "key")).toThrow("XREAD answered in a shape");
    }
  });

  it("imports only relative paths and nothing of Bun, so another project can copy it", () => {
    const directory = join(import.meta.dir, "../client");
    const files = [...readdirSync(directory).map((name) => join(directory, name)), join(import.meta.dir, "../contract.ts")];
    for (const file of files) {
      for (const [, specifier] of readFileSync(file, "utf8").matchAll(/from\s+"([^"]+)"/g)) expect(specifier).toStartWith(".");
    }
  });
});
