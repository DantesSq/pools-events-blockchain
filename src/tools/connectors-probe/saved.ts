import { appendFile } from "node:fs/promises";
import type { BlockRef } from "@/tracker/discovery/types";
import type { PoolPrice } from "./depth";

/** A pool read and found without a price is saved as `null`, so a rerun does not ask for it again. */
export type Saved = Map<string, PoolPrice | null>;
type Line = [key: string, sqrtPriceX96: string, liquidity: string, current: number | null, ticks: [number, string][] | null] | [key: string, null];

/**
 * The prices saved by earlier runs at `at`, or none when the file does not exist yet. The file starts
 * with its block, since a price read at another block would mix two states into one report.
 */
export async function loadSaved(path: string, at: Readonly<BlockRef>): Promise<Saved> {
  const saved: Saved = new Map();
  const file = Bun.file(path);
  if (!(await file.exists())) {
    await Bun.write(path, `${JSON.stringify(["block", String(at.number)])}\n`);
    return saved;
  }
  const [header, ...lines] = (await file.text()).split("\n").filter(Boolean);
  if (header !== JSON.stringify(["block", String(at.number)])) throw new Error(`${path} holds prices of another block than ${at.number}`);
  for (const line of lines) {
    const [key, sqrtPriceX96, liquidity, current, ticks] = JSON.parse(line) as Line;
    if (sqrtPriceX96 === null) { saved.set(key, null); continue; }
    saved.set(key, {
      sqrtPriceX96: BigInt(sqrtPriceX96), liquidity: BigInt(liquidity!),
      ...(current != null && ticks && { ticks: { current, initialized: ticks.map(([tick, liquidityNet]) => ({ tick, liquidityNet: BigInt(liquidityNet) })) } }),
    });
  }
  return saved;
}

export async function appendSaved(path: string, entries: ReadonlyArray<readonly [string, PoolPrice | null]>): Promise<void> {
  const lines = entries.map(([key, price]): Line => price === null ? [key, null] : [
    key, String(price.sqrtPriceX96), String(price.liquidity),
    price.ticks?.current ?? null, price.ticks?.initialized.map(({ tick, liquidityNet }) => [tick, String(liquidityNet)]) ?? null,
  ]);
  await appendFile(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
}
