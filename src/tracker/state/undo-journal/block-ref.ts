import { isHex } from "viem";
import type { BlockRef } from "../../discovery/types";
import { PageValidationError } from "../prepare-page";

export function copyBlockRef(block: BlockRef): Readonly<BlockRef> {
  if (typeof block.number !== "bigint" || block.number < 0n || !isHex(block.hash) || block.hash.length !== 66) {
    throw new PageValidationError("range", "Invalid state block reference");
  }
  return Object.freeze({ number: block.number, hash: block.hash.toLowerCase() as BlockRef["hash"] });
}
