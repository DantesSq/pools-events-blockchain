import { describe, expect, it } from "bun:test";
import { bandWidth } from "../band-width";

const hub = { role: "hub" } as const;
const stable = { role: "hub", stablecoin: true } as const;
const target = { role: "target" } as const;
const connector = { role: "connector" } as const;

describe("v4 band width (D36)", () => {
  it("gives two stablecoin hubs 5% both ways", () => {
    expect(bandWidth(stable, stable)).toEqual({ below: -513, above: 513 });
  });

  it("applies −30%…+60% to the price of the hub that is not a stablecoin", () => {
    expect(bandWidth(hub, stable)).toEqual({ below: -3_567, above: 4_701 });
    expect(bandWidth(stable, hub)).toEqual({ below: -4_701, above: 3_567 });
  });

  it("applies −50%…+150% to the price of the token that is not a hub", () => {
    expect(bandWidth(target, hub)).toEqual({ below: -6_932, above: 9_164 });
    expect(bandWidth(target, stable)).toEqual({ below: -6_932, above: 9_164 });
    expect(bandWidth(hub, connector)).toEqual({ below: -9_164, above: 6_932 });
  });

  it("takes the wider side both ways when neither token alone is the quote", () => {
    expect(bandWidth(target, connector)).toEqual({ below: -9_164, above: 9_164 });
    expect(bandWidth(hub, hub)).toEqual({ below: -4_701, above: 4_701 });
  });

  it("does not read a stablecoin mark on a token that is not a hub", () => {
    expect(bandWidth({ role: "target", stablecoin: true }, stable)).toEqual({ below: -6_932, above: 9_164 });
  });
});
