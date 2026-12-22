import type { Address } from "viem";
import type { NormalizedChain } from "@/types/chains";
import type { HookClass } from "@/pools/v4/core/hooks";
import type { BlockInterval } from "../logs/intervals";

/**
 * ONE RECORD SHAPE FOR EVERY SOURCE. A pool found through the subgraph, a factory log crawl or
 * `allPairs(i)` enumeration lands in the registry identically — the `source` column is provenance,
 * never a different kind of row. That is what lets the subgraph be an accelerator instead of the
 * design: whatever it covers, logs could have covered.
 *
 * Static metadata only. No reserves, no price, no token decimals — those belong to tracked state
 * and to the lazily-filled `tokens` table.
 */
export interface RegistryRecord {
  chain: NormalizedChain;
  family: "v2" | "v3" | "v4" | "algebra";
  protocol: string;
  /** factory (v2/v3) or PoolManager (v4), lowercase — half of a v4 pool's identity */
  sourceAddress: Address;
  /** pair/pool address, or v4 PoolId — lowercase 0x */
  poolId: `0x${string}`;
  token0: Address;
  token1: Address;
  /** null for v2: the fee comes from the protocol descriptor */
  fee: number | null;
  tickSpacing: number | null;
  hooks: Address | null;
  hookFlags: number | null;
  isDynamicFee: boolean | null;
  hookClass: HookClass | null;
  /** null when the source cannot know it (`allPairs` enumeration) */
  createdBlock: bigint | null;
  source: "subgraph" | "logs" | "allPairs";
}

export interface BlockRef {
  number: bigint;
  hash: `0x${string}`;
}

export interface DiscoveryPage {
  records: RegistryRecord[];
  /** rows the source returned but that failed verification — counted and logged, never inserted */
  rejected: number;
  /** opaque resume point: pass back as `after` to continue behind this page */
  cursor: string;
  /** A complete scanned interval, including empty blocks; absent for ID-ordered sources. */
  range?: BlockInterval;
}

/**
 * A way of enumerating the pools one deployment created.
 *
 * Three implementations exist or are planned — subgraph, factory log crawl, v2 `allPairs(i)` —
 * and all three fit the same two steps:
 *
 *  1. `pin()`  the block this source can vouch for RIGHT NOW. It must sit `discoveryConfirmations`
 *              behind head to avoid scanning the unstable tip. Throws when the
 *              source is unhealthy (indexing errors, excessive lag) — the caller falls back to
 *              another source, it does not retry a sick one.
 *  2. `page()` one page of the pools created in `[from, pin.number]`, in a STABLE order, so a
 *              crashed run resumes with `after` for IDs or uncovered ranges for logs. The caller
 *              loops. State reads use explicit block numbers at or below the pin.
 *
 * ID-ordered sources earn coverage only at completion. Log pages earn coverage individually,
 * after validation, in the same transaction as their records.
 */
export type DiscoverySource = BlockOrderedSource | IdOrderedSource;

export interface BlockOrderedSource {
  readonly id: "logs";
  pin(): Promise<BlockRef>;
  /** Callers check once before their first page; every page checks again after its reads. */
  checkPin(pin: BlockRef): Promise<void>;
  /** Starts at `from` and may stop before `to`; the next page starts at `range.to + 1`. */
  page(args: { from: bigint; to: bigint; pin: BlockRef }): Promise<DiscoveryPage & { range: BlockInterval }>;
}

export interface IdOrderedSource {
  readonly id: Exclude<RegistryRecord["source"], "logs">;
  pin(): Promise<BlockRef>;
  /** Pass the previous page's `cursor` as `after`; `undefined` when no rows remain, and none follow a page marked `last`. */
  page(args: { from: bigint; pin: BlockRef; after?: string }): Promise<(DiscoveryPage & { last: boolean }) | undefined>;
}
