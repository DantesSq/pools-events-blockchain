import { describe, expect, it } from "bun:test";
import type { Address } from "viem";
import { resolveV3Venue } from "@/pools/v3/protocols/registry";
import { getFlavour, type DiscoveryTarget } from "../flavours";
import { findDiscoveryDeployment } from "../targets";

const WETH = "0x4200000000000000000000000000000000000006";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const { target } = findDiscoveryDeployment("BASE", "v3", "uniswap");
const venue = resolveV3Venue("uniswap", "BASE");
const flavour = getFlavour("messari-v3");
const poolOf = (token0: Address, token1: Address, fee: number) => venue.protocol.poolAddress(venue.deployment, token0, token1, fee).toLowerCase();
const row = (id: string, tokens: string[], createdBlockNumber = "2000000") =>
  ({ id, inputTokens: tokens.map((token) => ({ id: token })), createdBlockNumber });

describe("Messari v3 subgraph rows", () => {
  it("finds the tier of a real pool from its address alone", () => {
    // WETH/USDC 0.05%, checked against the chain in the deployment file
    expect(flavour.toRecord(row("0xd0b53d9277642d899df5c87a3966a349a798f224", [WETH, USDC], "2112314"), target)).toEqual({
      chain: "BASE", family: "v3", protocol: "uniswap", sourceAddress: target.sourceAddress,
      poolId: "0xd0b53d9277642d899df5c87a3966a349a798f224", token0: WETH, token1: USDC, fee: 500, tickSpacing: 10,
      hooks: null, hookFlags: null, isDynamicFee: null, hookClass: null, createdBlock: 2_112_314n, source: "subgraph",
    });
  });

  it("maps rows as the subgraph gave them on 2026-12-18", () => {
    const rows = [
      row("0x0000051c3bd707d5aa50a28eeaf54fb2cbf91196", ["0x24ba86c5d0febedc37a4aad9e67f299b4a7d9f88", WETH], "27477496"),
      row("0x00000f5983451c31d85304b38563ce8893b557a8", [WETH, "0x6ccb79fdf6f5cd197c59ea5a7044cf342150ddec"], "36743327"),
      row("0x0000102fc6ce6dee1c693da23b2ee4f76df9462f", [WETH, "0x895623ec529c25b6ab49457c52853d0b3c188d94"], "28087153"),
    ];
    for (const entry of rows) {
      const record = flavour.toRecord(entry, target)!;
      expect(record.poolId).toBe(entry.id as Address);
      expect(poolOf(record.token0, record.token1, record.fee!)).toBe(entry.id);
    }
  });

  it("knows the tiers BASE alone has", () => {
    expect(flavour.toRecord(row(poolOf(WETH, USDC, 200), [WETH, USDC]), target)).toMatchObject({ fee: 200, tickSpacing: 4 });
    expect(flavour.toRecord(row(poolOf(WETH, USDC, 10_000), [WETH, USDC]), target)).toMatchObject({ fee: 10_000, tickSpacing: 200 });
  });

  it("rejects a row that is not this factory's pool of these two tokens", () => {
    const real = poolOf(WETH, USDC, 3000);
    const rejected = [
      row(real, [USDC, WETH]),
      row(real, [WETH, "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf"]),
      row(real, [WETH, USDC, USDC]),
      row(real, [WETH]),
      row(poolOf(WETH, USDC, 2500), [WETH, USDC]),
      row("0xD0B53D9277642d899DF5C87A3966A349A798F224", [WETH, USDC]),
      row(real, [WETH, USDC], "0x10"),
      { id: real, inputTokens: null, createdBlockNumber: "1" },
      { id: real, inputTokens: [null, { id: USDC }], createdBlockNumber: "1" },
    ];
    for (const entry of rejected) expect(flavour.toRecord(entry, target)).toBeNull();
  });

  it("refuses a factory no v3 protocol registers", () => {
    const stranger: DiscoveryTarget = { ...target, sourceAddress: "0x00000000000000000000000000000000000000aa" };
    expect(() => flavour.toRecord(row(poolOf(WETH, USDC, 500), [WETH, USDC]), stranger)).toThrow("registered v3 factory");
  });
});
