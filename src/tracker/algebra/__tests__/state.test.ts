import { describe, expect, it } from "bun:test";
import { encodeAbiParameters, encodeEventTopics, type Address, type Hex } from "viem";
import {
  ALGEBRA_FACTORY_POOL_EVENT,
  ALGEBRA_INTEGRAL_SWAP_EVENT,
  ALGEBRA_MINT_EVENT,
  ALGEBRA_TICK_SPACING_EVENT,
  ALGEBRA_V19_FEE_EVENT,
  ALGEBRA_V19_SWAP_EVENT,
} from "@/pools/algebra/core/events";
import { resolveAlgebraVenue } from "@/pools/algebra/protocols/registry";
import { MIGRATIONS, migrate } from "../../db/migrate";
import { openTrackerDb } from "../../db/open";
import { writeCheckpoint, readCheckpoint } from "../../db/repositories/checkpoints";
import { upsertPools, listPoolsByTokens } from "../../db/repositories/pools";
import { saveRegistryCopy, readRegistryCopy } from "../../db/repositories/registry-copies";
import { decodeCreationLog } from "../../discovery/creation-logs";
import { findDiscoveryDeployment } from "../../discovery/targets";
import type { EffectiveWhitelist } from "../../whitelist/manager";
import { selectAlgebraEligible } from "../selection";
import {
  algebraStateEvents,
  algebraStreamScope,
  applyAlgebraEvent,
  createAlgebraStream,
  decodeAlgebraState,
  encodeAlgebraState,
  type AlgebraTrackedState,
} from "../state";

const WETH: Address = "0x82af49447d8a07e3bd95bd0d56f35241523fbab1";
const USDC: Address = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
const V3_POOL: Address = "0xb1026b8e7276e7ac75410f1fcbbe21796e8f7526";
const V4_POOL: Address = "0x20cdea535dcf2b93bce5e4db8786ac5163e28d81";
const H = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;

function baseState(overrides: Partial<AlgebraTrackedState> = {}): AlgebraTrackedState {
  return {
    sqrtPriceX96: 10n ** 28n,
    tick: -203365,
    tickSpacing: 10,
    feeZto: 100,
    feeOtz: 100,
    liquidity: 100_000n,
    blockNumber: 10n,
    band: {
      lower: -204000,
      upper: -202000,
      ticks: new Map([
        [-203500, { liquidityGross: 100_000n, liquidityNet: 100_000n }],
        [-203000, { liquidityGross: 100_000n, liquidityNet: -100_000n }],
      ]),
      sorted: [-203500, -203000],
    },
    ...overrides,
  };
}

describe("Algebra state stream, events, codec, and reorg rollback", () => {
  it("merges Camelot V3 and Camelot V4 state events on Arbitrum and QuickSwap V3 on Polygon without decoder conflicts", () => {
    const { events, decoders } = algebraStateEvents("ARBITRUM");
    // 1.9: Swap, Mint, Burn, Fee(u16,u16), TickSpacing
    // Integral: Swap(overrideFee,pluginFee), Mint (shared), Burn(pluginFee), Fee(u16), TickSpacing (shared), Plugin, PluginConfig
    // Total unique topic0s = 10
    expect(events).toHaveLength(10);
    expect(decoders.size).toBe(10);

    const poly = algebraStateEvents("POLYGON");
    // v1.8: Swap, Mint, Burn, Fee(u16), TickSpacing
    expect(poly.events).toHaveLength(5);
    expect(poly.decoders.size).toBe(5);

    expect(() => algebraStateEvents("ETH")).toThrow("No algebra protocol is registered for ETH");
  });

  it("applies V1.9 Swap/Fee/TickSpacing, Integral directional overrideFee, Mint/Burn, and rolls back cleanly on reorg", () => {
    const stream = createAlgebraStream({
      chain: "ARBITRUM",
      reorgDepth: 5,
      initial: {
        cursor: { number: 10n, hash: H(10) },
        states: new Map([
          [V3_POOL, baseState()],
          [V4_POOL, baseState({ feeZto: 300, feeOtz: 300, pluginConfig: 215 })],
        ]),
      },
    });

    // Block 11: V1.9 Fee update + TickSpacing change + Integral Swap (0->1 overrideFee=100) + Mint
    const v19FeeTopics = encodeEventTopics({ abi: [ALGEBRA_V19_FEE_EVENT] }) as Hex[];
    const v19FeeData = encodeAbiParameters([{ type: "uint16" }, { type: "uint16" }], [137, 240]);

    const tsTopics = encodeEventTopics({ abi: [ALGEBRA_TICK_SPACING_EVENT] }) as Hex[];
    const tsData = encodeAbiParameters([{ type: "int24" }], [60]);

    const intSwapTopics = encodeEventTopics({ abi: [ALGEBRA_INTEGRAL_SWAP_EVENT], args: { sender: WETH, recipient: USDC } }) as Hex[];
    const intSwapData = encodeAbiParameters(
      [{ type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }, { type: "uint24" }, { type: "uint24" }],
      [1000n, -500n, 20n ** 20n, 90_000n, -203370, 100, 0],
    );

    const mintTopics = encodeEventTopics({ abi: [ALGEBRA_MINT_EVENT], args: { owner: WETH, bottomTick: -203400, topTick: -203200 } }) as Hex[];
    const mintData = encodeAbiParameters([{ type: "address" }, { type: "uint128" }, { type: "uint256" }, { type: "uint256" }], [WETH, 50_000n, 1n, 2n]);

    const mkLog = (address: Address, logIndex: number, topics: [Hex, ...Hex[]] | [], data: Hex) => ({
      address,
      blockNumber: 11n,
      blockHash: H(11),
      transactionHash: H(100 + logIndex),
      transactionIndex: logIndex,
      logIndex,
      removed: false,
      topics,
      data,
    });

    stream.applyPage(
      {
        from: 11n,
        to: 11n,
        logs: [
          mkLog(V3_POOL, 0, v19FeeTopics as [Hex, ...Hex[]], v19FeeData),
          mkLog(V3_POOL, 1, tsTopics as [Hex, ...Hex[]], tsData),
          mkLog(V4_POOL, 2, intSwapTopics as [Hex, ...Hex[]], intSwapData),
          mkLog(V4_POOL, 3, mintTopics as [Hex, ...Hex[]], mintData),
        ],
      },
      { number: 11n, hash: H(11) },
      [{ number: 11n, hash: H(11), parentHash: H(10) }],
    );

    const v3After = stream.states().get(V3_POOL)!;
    expect(v3After.feeZto).toBe(137);
    expect(v3After.feeOtz).toBe(240);
    expect(v3After.tickSpacing).toBe(60);

    const v4After = stream.states().get(V4_POOL)!;
    expect(v4After.tick).toBe(-203370);
    expect(v4After.feeZto).toBe(100); // updated by overrideFee for zeroForOne=true
    expect(v4After.feeOtz).toBe(300); // untouched until 1->0 swap
    expect(v4After.liquidity).toBe(140_000n); // 90_000 + 50_000 in-range mint
    expect(v4After.band!.ticks.get(-203400)).toEqual({ liquidityGross: 50_000n, liquidityNet: 50_000n });

    // Reorg back to block 10: every change must unwind identically
    stream.rollback({ number: 10n, hash: H(10) });
    expect(stream.states().get(V3_POOL)).toEqual(baseState());
    expect(stream.states().get(V4_POOL)).toEqual(baseState({ feeZto: 300, feeOtz: 300, pluginConfig: 215 }));
  });

  it("fails closed when an unsupported pluginConfig arrives", () => {
    const next = applyAlgebraEvent(
      baseState({ pluginConfig: 215 }),
      { kind: "plugin-config", pluginConfig: 999 },
      { address: V4_POOL, blockNumber: 12n, blockHash: H(12), transactionHash: H(200), transactionIndex: 0, logIndex: 0, removed: false, topics: [], data: "0x" },
    );
    expect(next.inconsistent).toBe(true);
    expect(next.band).toBeUndefined();
  });

  it("round-trips AlgebraTrackedState through checkpoint JSON codec", () => {
    const original = baseState({ feeZto: 100, feeOtz: 499, pluginConfig: 215, plugin: "0x00977203ea61a7960b2317e006e3b9d7d4223e46" });
    const roundTripped = decodeAlgebraState(encodeAlgebraState(original));
    expect(roundTripped).toEqual(original);
  });
});

describe("Algebra discovery, eligibility, and DB migration 007", () => {
  it("decodes Camelot V3 & V4 Pool creation logs with CREATE2 verification", () => {
    for (const [protocol, expectedPool] of [["camelot-v3", V3_POOL], ["camelot-v4", V4_POOL]] as const) {
      const deployment = findDiscoveryDeployment("ARBITRUM", "algebra", protocol);
      const topics = encodeEventTopics({ abi: [ALGEBRA_FACTORY_POOL_EVENT], args: { token0: WETH, token1: USDC } }) as Hex[];
      const data = encodeAbiParameters([{ type: "address" }], [expectedPool]);
      const { record } = decodeCreationLog(deployment, {
        address: deployment.target.sourceAddress,
        blockNumber: deployment.deployBlock + 10n,
        blockHash: H(1),
        transactionHash: H(2),
        transactionIndex: 0,
        logIndex: 0,
        removed: false,
        topics: topics as [Hex, ...Hex[]],
        data,
      });
      expect(record).toMatchObject({
        chain: "ARBITRUM",
        family: "algebra",
        protocol,
        poolId: expectedPool,
        token0: WETH,
        token1: USDC,
        fee: null,
        tickSpacing: null,
      });
    }
  });

  it("migrates a populated v6 database to v7 and stores algebra pools, checkpoints, and registry copies", () => {
    const db = openTrackerDb(":memory:");
    try {
      // Apply migrations 1..6 first and insert a v2 pool so we verify data preservation across table recreation
      migrate(db, MIGRATIONS.slice(0, 6));
      upsertPools(db, [{
        chain: "ARBITRUM", family: "v2", protocol: "uniswap", sourceAddress: "0xf1d7cc64fb4452f05c4981af63927e1b4541adab",
        poolId: "0xf64dfe17c8b87f012fcf50fbda1d62bfa148366a", token0: WETH, token1: USDC,
        fee: null, tickSpacing: null, hooks: null, hookFlags: null, isDynamicFee: null, hookClass: null,
        createdBlock: 150_500_000n, source: "logs",
      }]);

      // Apply migration 7
      expect(migrate(db)).toEqual([7]);

      // Existing v2 row survived with indexes intact
      expect(listPoolsByTokens(db, { chain: "ARBITRUM", family: "v2" }, [WETH, USDC])).toHaveLength(1);

      // Insert Camelot V3 & V4 algebra pools
      const v3Factory = resolveAlgebraVenue("camelot-v3", "ARBITRUM").deployment.factory.toLowerCase() as Address;
      const v4Factory = resolveAlgebraVenue("camelot-v4", "ARBITRUM").deployment.factory.toLowerCase() as Address;
      expect(upsertPools(db, [
        {
          chain: "ARBITRUM", family: "algebra", protocol: "camelot-v3", sourceAddress: v3Factory,
          poolId: V3_POOL, token0: WETH, token1: USDC,
          fee: null, tickSpacing: null, hooks: null, hookFlags: null, isDynamicFee: null, hookClass: null,
          createdBlock: 101_200_000n, source: "logs",
        },
        {
          chain: "ARBITRUM", family: "algebra", protocol: "camelot-v4", sourceAddress: v4Factory,
          poolId: V4_POOL, token0: WETH, token1: USDC,
          fee: null, tickSpacing: null, hooks: null, hookFlags: null, isDynamicFee: null, hookClass: null,
          createdBlock: 391_900_000n, source: "logs",
        },
      ])).toBe(2);

      const pools = listPoolsByTokens(db, { chain: "ARBITRUM", family: "algebra" }, [WETH, USDC]);
      expect(pools).toHaveLength(2);

      const whitelist: EffectiveWhitelist = {
        tokens: new Map([
          [WETH, { address: WETH, role: "hub", sources: ["manual"] }],
          [USDC, { address: USDC, role: "hub", stablecoin: true, sources: ["manual"] }],
        ]),
        denied: new Set(),
      };
      const eligible = selectAlgebraEligible(pools, whitelist, "ARBITRUM");
      expect(eligible.get(V3_POOL)?.variant).toBe("v1.9");
      expect(eligible.get(V4_POOL)?.variant).toBe("integral");

      // Checkpoints & registry copies accept family='algebra'
      const scope = algebraStreamScope("ARBITRUM");
      const cursor = { number: 500n, hash: H(500) };
      writeCheckpoint(db, {
        scope,
        cursor,
        states: new Map([[V3_POOL, encodeAlgebraState(baseState())]]),
        statuses: new Map([[V3_POOL, "synced"]]),
      });
      const restored = readCheckpoint(db, scope, cursor);
      expect(restored?.states.has(V3_POOL)).toBe(true);

      const copyDb = openTrackerDb(":memory:");
      try {
        migrate(copyDb);
        saveRegistryCopy(copyDb, db, { chain: "ARBITRUM", family: "algebra" }, {
          pools, tokens: new Set([WETH, USDC]), previous: undefined, version: 3,
        });
        expect(readRegistryCopy(copyDb, { chain: "ARBITRUM", family: "algebra" })?.version).toBe(3);
      } finally {
        copyDb.close();
      }
    } finally {
      db.close();
    }
  });
});
