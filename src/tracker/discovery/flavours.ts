import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import { resolveV2Venue } from "@/pools/v2/protocols/registry";
import { classifyHooks, hookFlags, isDynamicFee } from "@/pools/v4/core/hooks";
import { deriveV4PoolId } from "@/pools/v4/core/pool-id";
import type { RegistryRecord } from "./types";

/**
 * What a subgraph CALLS things, per `SubgraphRef.schemaFlavour`.
 *
 * Forks and republishers rename entities and fields freely, so none of this is assumed at query
 * time: the source introspects `typeName` first and refuses to run if any of `requiredFields` is
 * missing. The names below were read from the live schemas, not from documentation — and the two
 * v4 subgraphs prove the point: Uniswap's own calls the fee `feeTier`, the one used here `fee`.
 *
 * Only flavours that have been INTROSPECTED AND USED are listed.
 */
export interface SubgraphFlavour {
  family: RegistryRecord["family"];
  /** GraphQL type to introspect */
  typeName: string;
  /** root collection field */
  collection: string;
  /** fields of `typeName` the mapping depends on */
  requiredFields: readonly string[];
  /** selection set for one row */
  selection: string;
  /** the `where` field holding the creation block */
  createdBlockField: string;
  /**
   * GraphQL type of that field. `String` is a TRAP: `_gte` then compares LEXICALLY, so "9999999"
   * sorts after "10000000". It is only correct while every block number in the queried range has
   * the same number of digits, which the source asserts before it sends anything.
   */
  createdBlockType: "BigInt" | "String";
  /** null = the row failed validation and must be REJECTED, never inserted */
  toRecord(row: unknown, target: DiscoveryTarget): RegistryRecord | null;
}

/** The deployment a discovery run is enumerating. */
export interface DiscoveryTarget {
  chain: NormalizedChain;
  family: RegistryRecord["family"];
  protocol: string;
  /** factory or PoolManager, lowercase */
  sourceAddress: Address;
}

const LOWERCASE_ADDRESS = /^0x[0-9a-f]{40}$/;
const LOWERCASE_BYTES32 = /^0x[0-9a-f]{64}$/;
const DECIMAL = /^\d+$/;
const isAddress = (value: unknown): value is Address =>
  typeof value === "string" && LOWERCASE_ADDRESS.test(value);
const isBlock = (value: unknown): value is string => typeof value === "string" && DECIMAL.test(value);

/** Uniswap's v2-subgraph — introspected 2026-09-20 (deployment QmZzsQGD…AvV7zE). */
const UNISWAP_V2: SubgraphFlavour = {
  family: "v2",
  typeName: "Pair",
  collection: "pairs",
  requiredFields: ["id", "token0", "token1", "createdAtBlockNumber"],
  selection: "id token0 { id } token1 { id } createdAtBlockNumber",
  createdBlockField: "createdAtBlockNumber",
  createdBlockType: "BigInt",

  toRecord(row, target) {
    const r = row as {
      id?: unknown;
      token0?: { id?: unknown };
      token1?: { id?: unknown };
      createdAtBlockNumber?: unknown;
    };
    if (!isAddress(r.id) || !isAddress(r.token0?.id) || !isAddress(r.token1?.id)) return null;
    if (!isBlock(r.createdAtBlockNumber)) return null;
    // the factory sorts before deploying; a row that disagrees is not describing a real pair
    if (!(r.token0.id < r.token1.id)) return null;
    // What a `PairCreated` log is held to (`decodeUniV2Creation`): the address is this factory's
    // pair of these two tokens, or the row is another factory's, or its tokens are wrong. A
    // subgraph is anyone's code, and the count check alone would pass a pair with the wrong tokens.
    const venue = resolveV2Venue(target.protocol, target.chain);
    if (venue.deployment.factory.toLowerCase() !== target.sourceAddress) throw new Error("Subgraph rows need the registered v2 factory");
    if (venue.protocol.pairAddress(venue.deployment, r.token0.id, r.token1.id).toLowerCase() !== r.id) return null;

    return {
      chain: target.chain,
      family: "v2",
      protocol: target.protocol,
      sourceAddress: target.sourceAddress,
      poolId: r.id,
      token0: r.token0.id,
      token1: r.token1.id,
      fee: null,
      tickSpacing: null,
      hooks: null,
      hookFlags: null,
      isDynamicFee: null,
      hookClass: null,
      createdBlock: BigInt(r.createdAtBlockNumber),
      source: "subgraph",
    };
  },
};

/**
 * A v4 mainnet subgraph whose Pool carries `fee` (Int), `hooks` (String) and
 * `createdAtBlockNumber` (STRING) — introspected 2026-09-20, deployment QmZFHYDC…ZDNGgX.
 *
 * Used INSTEAD of Uniswap's own v4 subgraph, which has carried `hasIndexingErrors` since block
 * 23,974,302 and is refused by the gateway for every later block. This one was vetted the same
 * day: right PoolManager, four on-chain `Initialize` logs matched field for field, and four
 * 10k-block windows (one near head, 977 pools) matched the chain's Initialize logs exactly.
 *
 * It is a THIRD-PARTY index, so nothing it says about a key is trusted: the PoolId is re-derived
 * from the row's own (currency0, currency1, fee, tickSpacing, hooks) and must equal the row id.
 * A mismatch rejects the row — and a rejected row withholds coverage for the whole run.
 */
const V4_FEE_FIELD: SubgraphFlavour = {
  family: "v4",
  typeName: "Pool",
  collection: "pools",
  requiredFields: ["id", "token0", "token1", "fee", "tickSpacing", "hooks", "createdAtBlockNumber"],
  selection: "id token0 { id } token1 { id } fee tickSpacing hooks createdAtBlockNumber",
  createdBlockField: "createdAtBlockNumber",
  createdBlockType: "String",

  toRecord(row, target) {
    const r = row as {
      id?: unknown;
      token0?: { id?: unknown };
      token1?: { id?: unknown };
      fee?: unknown;
      tickSpacing?: unknown;
      hooks?: unknown;
      createdAtBlockNumber?: unknown;
    };
    if (typeof r.id !== "string" || !LOWERCASE_BYTES32.test(r.id)) return null;
    if (!isAddress(r.token0?.id) || !isAddress(r.token1?.id)) return null;
    if (!Number.isInteger(r.fee) || !Number.isInteger(r.tickSpacing)) return null;
    if (typeof r.hooks !== "string" || !isBlock(r.createdAtBlockNumber)) return null;
    const hooks = r.hooks.toLowerCase();
    if (!isAddress(hooks)) return null;

    const fee = r.fee as number;
    const tickSpacing = r.tickSpacing as number;
    let derived: string;
    try {
      derived = deriveV4PoolId({ currency0: r.token0.id, currency1: r.token1.id, fee, tickSpacing, hooks });
    } catch {
      return null; // a fee or tickSpacing outside uint24/int24 cannot be a real key
    }
    if (derived !== r.id) return null;

    const flags = hookFlags(hooks);
    const dynamic = isDynamicFee(fee);
    return {
      chain: target.chain,
      family: "v4",
      protocol: target.protocol,
      sourceAddress: target.sourceAddress,
      poolId: r.id as `0x${string}`,
      token0: r.token0.id,
      token1: r.token1.id,
      fee,
      tickSpacing,
      hooks,
      hookFlags: flags,
      isDynamicFee: dynamic,
      hookClass: classifyHooks(flags, dynamic),
      createdBlock: BigInt(r.createdAtBlockNumber),
      source: "subgraph",
    };
  },
};

const FLAVOURS: Record<string, SubgraphFlavour> = {
  "uniswap-v2": UNISWAP_V2,
  "v4-fee-field": V4_FEE_FIELD,
};

export function getFlavour(schemaFlavour: string): SubgraphFlavour {
  const flavour = FLAVOURS[schemaFlavour];
  if (!flavour) {
    throw new Error(
      `no subgraph mapping for flavour "${schemaFlavour}" — known: ${Object.keys(FLAVOURS).join(", ")}`
    );
  }
  return flavour;
}
