import type { Database } from "bun:sqlite";
import { findGaps, type BlockInterval } from "../../logs/intervals";

/**
 * A pool scan made by another tool: one SQLite file per chain holding the pools its factories
 * created (`pools`), how far each factory was read (`coverage`) and the block segments the scan ran
 * in (`segments`). Somebody else's schema, only ever read, so nothing a row says is taken as typed.
 */
export type ScanFile = Database;

export type ScanRow = {
  family: unknown; factory: unknown; pool: unknown; token0: unknown; token1: unknown;
  fee: unknown; tickSpacing: unknown; hooks: unknown; tx: unknown;
  block: bigint; logIndex: number;
};

function isWholeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The blocks the scan vouches for one factory, and the name the scan gives it. Throws unless the
 * file has exactly one coverage row for the factory and every segment across that row's range was
 * read to its end: a scan stopped half way leaves a hole no later row would show.
 */
export function scanFileCoverage(file: ScanFile, family: string, factory: string): BlockInterval & { protocol: string } {
  const rows = file.query<{ protocol: unknown; from_block: unknown; scanned_to: unknown }, [string, string]>(
    "SELECT protocol, from_block, scanned_to FROM coverage WHERE family = ? AND factory = ?"
  ).all(family, factory);
  const row = rows[0];
  if (rows.length !== 1 || !row || typeof row.protocol !== "string" || !isWholeNumber(row.from_block) ||
    !isWholeNumber(row.scanned_to) || row.scanned_to < row.from_block) {
    throw new Error(`Scan file has no single usable coverage row for ${family} ${factory}`);
  }
  const range = { from: BigInt(row.from_block), to: BigInt(row.scanned_to) };
  const read: BlockInterval[] = [];
  for (const segment of file.query<{ from_block: unknown; scanned_to: unknown }, []>("SELECT from_block, scanned_to FROM segments").all()) {
    if (isWholeNumber(segment.from_block) && isWholeNumber(segment.scanned_to) && segment.scanned_to >= segment.from_block) {
      read.push({ from: BigInt(segment.from_block), to: BigInt(segment.scanned_to) });
    }
  }
  if (findGaps(read, range).length > 0) {
    throw new Error(`Scan file's segments were not all read across ${range.from}..${range.to} for ${family} ${factory}`);
  }
  return { protocol: row.protocol, ...range };
}

/**
 * One page of a scan protocol's rows created in `range`, in chain order. It ends with the block
 * holding the `limit`-th row, taken whole, so no block is split between two pages; with fewer rows
 * left it runs to the end of the range.
 */
export function scanFilePage(file: ScanFile, protocol: string, range: BlockInterval, limit: number): { rows: ScanRow[]; to: bigint } {
  const last = file.query<{ block: unknown }, [string, bigint, bigint, number]>(
    "SELECT block FROM pools WHERE protocol = ? AND block >= ? AND block <= ? ORDER BY block, log_index LIMIT 1 OFFSET ?"
  ).get(protocol, range.from, range.to, limit - 1);
  if (last && !isWholeNumber(last.block)) throw new Error("Scan file row has no usable block");
  const to = last ? BigInt(last.block as number) : range.to;
  const rows = file.query<Omit<ScanRow, "block" | "logIndex"> & { block: unknown; logIndex: unknown }, [string, bigint, bigint]>(
    "SELECT family, factory, pool, token0, token1, fee, tick_spacing AS tickSpacing, hooks, tx, block, log_index AS logIndex " +
    "FROM pools WHERE protocol = ? AND block >= ? AND block <= ? ORDER BY block, log_index"
  ).all(protocol, range.from, to);
  return { to, rows: rows.map((row) => {
    if (!isWholeNumber(row.block) || !isWholeNumber(row.logIndex)) throw new Error("Scan file row has no usable block or log index");
    return { ...row, block: BigInt(row.block), logIndex: row.logIndex };
  }) };
}
