import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { Address } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import fixture from "@/sources/binance/__fixtures__/coin-list.json";
import { migrate } from "../../db/migrate";
import { openTrackerDb } from "../../db/open";
import { listWhitelistRows } from "../../db/repositories/whitelist";
import type { WhitelistManager } from "../../whitelist/manager";
import { startWhitelist } from "../whitelist";

const WETH = ETHEREUM.wrappedNative.address.toLowerCase() as Address;
// coins of the recorded Binance answer with a contract on ETH
const BINANCE_ON_ETH: Address[] = ["0xfab99fcf605fd8f4593edb70a43ba56542777777", "0xce24439f2d9c6a2289f741120fe202248b666666",
  "0xb8c77482e45f1f44de1745f52c74426c631bdd52", "0x2b915b505c017abb1547aa5ab355fbe69865cc6d"];

function database() {
  const db = openTrackerDb(":memory:");
  migrate(db);
  return db;
}

function fromBinance(manager: WhitelistManager): Address[] {
  return [...manager.effective().tokens.values()].filter((token) => token.sources.includes("binance")).map((token) => token.address);
}

describe("runner whitelist", () => {
  afterEach(() => { mock.restore(); });

  /** the real manual list of ETH, and Binance answered from the recorded fixture */
  async function start(binanceTargets: boolean, db = database()) {
    spyOn(console, "info").mockImplementation(() => {});
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => Response.json(fixture.response)) as unknown as typeof fetch);
    const manager = await startWhitelist(db, ETHEREUM, { binanceTargets });
    manager.stop();
    return { db, manager, fetched };
  }

  it("applies only the manual list by default and never asks Binance", async () => {
    const t = await start(false);
    expect(t.manager.effective().tokens.get(WETH)).toMatchObject({ role: "hub", sources: ["manual"] });
    expect(fromBinance(t.manager)).toEqual([]);
    expect(t.fetched).not.toHaveBeenCalled();
  });

  it("with Binance targets, applies that list too before the first step", async () => {
    const t = await start(true);
    expect(t.manager.effective().tokens.get(WETH)).toMatchObject({ role: "hub", sources: ["manual"] });
    expect(fromBinance(t.manager).sort()).toEqual([...BINANCE_ON_ETH].sort());
  });

  it("ignores Binance rows of an earlier run when the flag is off", async () => {
    const first = await start(true);
    expect(listWhitelistRows(first.db, "ETH", "binance")).toHaveLength(BINANCE_ON_ETH.length);
    mock.restore();
    const second = await start(false, first.db);
    expect(listWhitelistRows(second.db, "ETH", "binance")).toHaveLength(BINANCE_ON_ETH.length);
    expect(fromBinance(second.manager)).toEqual([]);
  });
});
