import { describe, expect, it } from "bun:test";
import { deriveV4PoolId } from "@/pools/v4/core/pool-id";
import { getFlavour } from "../flavours";
import type { GraphqlClient } from "../graphql";
import { SubgraphDiscoverySource } from "../subgraph-source";
import type { RegistryRecord } from "../types";
import v2Fixture from "../__fixtures__/uniswap-v2.ETH.json";
import v4Fixture from "../__fixtures__/uniswap-v4.ETH.json";

/**
 * Deterministic replay of REAL sessions against the mainnet subgraphs, recorded by
 * `src/tools/record-subgraph-fixture.ts`. The synthetic suite proves the mechanics; this proves
 * the mappings against what the subgraphs actually return — real ids, real field shapes, the real
 * introspection payloads.
 *
 * The replay client is STRICT: a query or variables that differ from the recording by one
 * character throw, so any change to what we send the gateway shows up here as a failure and not
 * in production as a billed surprise. Re-record deliberately when that happens.
 */

type Fixture = typeof v2Fixture;
const key = (query: string, variables?: unknown) => JSON.stringify([query, variables ?? null]);

function replayOf(fixture: Fixture) {
  const recorded = new Map(
    fixture.exchanges.map((e) => [key(e.query, (e as { variables?: unknown }).variables), e.data])
  );
  const asked: string[] = [];
  const client: GraphqlClient = {
    async query<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
      const data = recorded.get(key(query, variables));
      if (data === undefined) {
        throw new Error(`not in the recording: ${query.slice(0, 80)} ${JSON.stringify(variables)}`);
      }
      asked.push(key(query, variables));
      return data as T;
    },
  };
  const source = new SubgraphDiscoverySource({
    client,
    flavour: getFlavour(fixture.schemaFlavour),
    target: {
      chain: "ETH",
      family: fixture.family as RegistryRecord["family"],
      protocol: fixture.protocol,
      sourceAddress: fixture.sourceAddress as `0x${string}`,
    },
    confirmations: 32,
    maxLagBlocks: 300,
    getHead: async () => BigInt(fixture.head),
    getBlockHash: async () => fixture.pin.hash as `0x${string}`,
    pageSize: fixture.pageSize,
  });

  async function twoPages(): Promise<RegistryRecord[]> {
    const pin = await source.pin();
    const records: RegistryRecord[] = [];
    let after: string | undefined;
    for (let pages = 0; pages < 2; pages++) { // the recording holds two pages
      const page = await source.page({ from: BigInt(fixture.deployBlock), pin, after });
      if (!page) break;
      expect(page.rejected).toBe(0);
      records.push(...page.records);
      if (page.last) break;
      after = page.cursor;
    }
    return records;
  }
  return { source, recorded, asked, twoPages };
}

for (const fixture of [v2Fixture, v4Fixture as unknown as Fixture]) {
  describe(`${fixture.protocol} ${fixture.family} subgraph — recorded session`, () => {
    const replay = replayOf(fixture);

    it("reproduces the recorded pin from the recorded _meta and head", async () => {
      expect(await replay.source.pin()).toEqual({
        number: BigInt(fixture.pin.number),
        hash: fixture.pin.hash as `0x${string}`,
      });
    });

    it("maps every real row to a registry record — none rejected, id_gt order kept", async () => {
      const records = await replay.twoPages();
      expect(records).toHaveLength(fixture.pageSize * 2);

      for (const record of records) {
        expect(record).toMatchObject({
          chain: "ETH",
          family: fixture.family,
          protocol: fixture.protocol,
          sourceAddress: fixture.sourceAddress,
          source: "subgraph",
        });
        expect(record.token0 < record.token1).toBe(true);
        expect(record.createdBlock!).toBeGreaterThanOrEqual(BigInt(fixture.deployBlock));
        expect(record.createdBlock!).toBeLessThanOrEqual(BigInt(fixture.pin.number));
      }
      const ids = records.map((r) => r.poolId);
      expect([...ids].sort()).toEqual(ids);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it("sent exactly the recorded requests", () => {
      expect(new Set(replay.asked)).toEqual(new Set(replay.recorded.keys()));
    });
  });
}

describe("family-specific columns on the real rows", () => {
  it("v2: a pair address, and no fee — the fee belongs to the protocol descriptor", async () => {
    for (const record of await replayOf(v2Fixture).twoPages()) {
      expect(record.poolId).toMatch(/^0x[0-9a-f]{40}$/);
      expect(record).toMatchObject({ fee: null, tickSpacing: null, hooks: null, hookFlags: null, hookClass: null });
    }
  });

  it("v4: a PoolId that re-derives from the row's own key, plus the hook columns", async () => {
    for (const record of await replayOf(v4Fixture as unknown as Fixture).twoPages()) {
      expect(record.poolId).toMatch(/^0x[0-9a-f]{64}$/);
      expect(
        deriveV4PoolId({
          currency0: record.token0,
          currency1: record.token1,
          fee: record.fee!,
          tickSpacing: record.tickSpacing!,
          hooks: record.hooks!,
        })
      ).toBe(record.poolId);
      expect(record.hookFlags).toBe(Number(BigInt(record.hooks!) & 0x3fffn));
      expect(record.isDynamicFee).toBe(record.fee === 0x800000);
      expect([0, 1, 2, 3]).toContain(record.hookClass!);
    }
  });
});
