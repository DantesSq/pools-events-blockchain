import type { Hash, Hex } from "viem";
import type { BlockHeader, LogPage } from "./types";

/** One range read of the newest blocks: every log of `selectors` from `from` to `to`, on the chain that ends at `head`. */
export type TipAnswer = Readonly<{
  from: bigint;
  to: bigint;
  /** the hash of block `to` */
  head: Hash;
  selectors: ReadonlySet<Hex>;
  /** only the blocks that have a log */
  blocks: ReadonlyMap<bigint, { hash: Hash; logs: LogPage["logs"] }>;
}>;

/**
 * The range reads of a chain with `headSockets`, kept while the head journal holds their last block
 * (D68). That block is what makes an answer usable: the journal is linked, so while it holds the
 * answer's `head` every older block in it is on the chain the answer was read from, and one
 * without a log there is an empty block, not a missing one.
 */
export class TipAnswers {
  private kept: TipAnswer[] = [];

  /** `answer`'s own head is not in the journal yet: the head tracker takes it after this. */
  keep(answer: TipAnswer, journal: readonly BlockHeader[]): void {
    const journaled = new Set(journal.map(({ hash }) => hash));
    this.kept = [...this.kept.filter(({ head }) => journaled.has(head)), answer];
  }

  /** A journaled block's logs; undefined when no kept answer speaks for it. */
  logsAt(block: BlockHeader, journaled: ReadonlySet<Hash>, selectors: readonly Hex[]): LogPage["logs"] | undefined {
    for (const answer of this.kept) {
      if (block.number < answer.from || block.number > answer.to || !journaled.has(answer.head)) continue;
      if (!selectors.every((selector) => answer.selectors.has(selector))) continue;
      const found = answer.blocks.get(block.number);
      if (!found) return [];
      if (found.hash === block.hash) return found.logs;
    }
    return undefined;
  }
}
