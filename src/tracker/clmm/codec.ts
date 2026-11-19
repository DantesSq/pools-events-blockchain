import type { TickBand } from "./band";

export const UNSIGNED = /^(0|[1-9][0-9]*)$/;
export const SIGNED = /^(0|-?[1-9][0-9]*)$/;

/** `label` names the state in errors, as `"v4 checkpoint state"`. */
export function decimalField(value: unknown, pattern: RegExp, field: string, label: string): bigint {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`${label}: ${field} is not a decimal string`);
  return BigInt(value);
}

export function integerField(value: unknown, field: string, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(`${label}: ${field} is not an integer`);
  return value;
}

/** Checkpoint form of a band: its bounds and its ticks as `[tick, liquidityGross, liquidityNet]`, ascending. */
export function encodeBand(band: TickBand) {
  return {
    lower: band.lower, upper: band.upper, ticks: band.sorted.map((tick) => {
      const held = band.ticks.get(tick)!;
      return [tick, String(held.liquidityGross), String(held.liquidityNet)];
    }),
  };
}

export function decodeBand(value: unknown, label: string): TickBand {
  if (value === null || typeof value !== "object") throw new Error(`${label}: band is not an object`);
  const { lower, upper, ticks } = value as Record<string, unknown>;
  const band: TickBand = { lower: integerField(lower, "band.lower", label), upper: integerField(upper, "band.upper", label), ticks: new Map(), sorted: [] };
  if (band.lower > band.upper || !Array.isArray(ticks)) throw new Error(`${label}: band is malformed`);
  for (const entry of ticks) {
    if (!Array.isArray(entry) || entry.length !== 3) throw new Error(`${label}: band tick is not a triple`);
    const tick = integerField(entry[0], "band tick", label);
    const liquidityGross = decimalField(entry[1], UNSIGNED, "band liquidityGross", label);
    const liquidityNet = decimalField(entry[2], SIGNED, "band liquidityNet", label);
    if (tick < band.lower || tick > band.upper || tick <= (band.sorted.at(-1) ?? -Infinity) || liquidityGross === 0n) {
      throw new Error(`${label}: band ticks are not the band's initialized ticks in ascending order`);
    }
    band.ticks.set(tick, { liquidityGross, liquidityNet });
    band.sorted.push(tick);
  }
  return band;
}
