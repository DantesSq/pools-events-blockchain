import { isHex } from "viem";
import type { BlockRef } from "../../discovery/types";
import type { BlockHeader } from "../../logs/types";
import { PageValidationError } from "../prepare-page";
import { copyBlockRef } from "./block-ref";
import { oldestUndoAncestor } from "./create";
import type { UndoBlock, UndoJournal } from "./types";

export function appendUndoPage<State>(
  journal: UndoJournal<State>,
  end: BlockRef,
  blocks: readonly UndoBlock<State>[],
  headers: readonly BlockHeader[]
): UndoJournal<State> {
  const tip = copyBlockRef(end);
  if (tip.number <= journal.tip.number) throw new PageValidationError("range", "Undo page must advance the journal");
  validateBlockOrder(blocks, journal.tip.number, tip.number);
  const oldestAncestor = oldestUndoAncestor(journal, tip.number);
  const hashes = collectWitnesses(journal, tip, headers, oldestAncestor);
  return {
    reorgDepth: journal.reorgDepth, oldestAncestor, tip, hashes,
    blocks: [...journal.blocks, ...blocks].filter((block) => block.number > oldestAncestor),
    // an admit at or below the oldest reachable ancestor can no longer be rolled back past
    admits: new Map([...journal.admits].filter(([, number]) => number > oldestAncestor)),
  };
}

function validateBlockOrder<State>(blocks: readonly UndoBlock<State>[], after: bigint, through: bigint): void {
  let previous = after;
  for (const block of blocks) {
    if (typeof block.number !== "bigint" || block.number <= previous || block.number > through) {
      throw new PageValidationError("range", "Undo blocks must be ordered within the new page");
    }
    previous = block.number;
  }
}

function collectWitnesses<State>(
  journal: UndoJournal<State>,
  end: BlockRef,
  headers: readonly BlockHeader[],
  oldestAncestor: bigint
): ReadonlyMap<bigint, BlockRef["hash"]> {
  const hashes = new Map(journal.hashes);
  addWitness(hashes, end);
  for (const header of headers) addWitness(hashes, copyBlockRef(header));
  for (const header of headers) {
    if (!isHex(header.parentHash) || header.parentHash.length !== 66) {
      throw new PageValidationError("range", "Invalid undo header parent hash");
    }
    const parent = hashes.get(header.number - 1n);
    if (parent !== undefined && parent !== header.parentHash.toLowerCase()) {
      throw new PageValidationError("journal-mismatch", "Undo header does not link to the witnessed branch");
    }
  }
  // Hashes of empty blocks are witnesses too; log presence must not determine rollback eligibility.
  return new Map([...hashes].filter(([number]) => number >= oldestAncestor && number <= end.number));
}

function addWitness(hashes: Map<bigint, BlockRef["hash"]>, block: BlockRef): void {
  const known = hashes.get(block.number);
  if (known !== undefined && known !== block.hash) {
    throw new PageValidationError("journal-mismatch", "Undo header conflicts with an already witnessed block");
  }
  hashes.set(block.number, block.hash);
}
