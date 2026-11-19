import type { BlockRef, RegistryRecord } from "../../discovery/types";

export type PoolId = RegistryRecord["poolId"];

/** The state each changed pool had BEFORE this block was applied. */
export type UndoBlock<State> = Readonly<{
  number: bigint;
  before: ReadonlyMap<PoolId, State>;
}>;

/**
 * Memory-only record of the last `reorgDepth` blocks, enough to roll the stream back to any of
 * them: before-images per block, the hash of every block in the window (empty ones too, so a
 * fork point can be verified), and the block each pool's snapshot was pinned to.
 * `tip` mirrors the stream cursor so the journal can validate pages and rollbacks on its own.
 */
export type UndoJournal<State> = Readonly<{
  reorgDepth: bigint;
  oldestAncestor: bigint;
  tip: Readonly<BlockRef>;
  hashes: ReadonlyMap<bigint, BlockRef["hash"]>;
  blocks: readonly UndoBlock<State>[];
  admits: ReadonlyMap<PoolId, bigint>;
}>;
