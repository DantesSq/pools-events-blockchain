import { erc20Abi, erc20Abi_bytes32, hexToString, type Address } from "viem";
import type { BlockRef } from "../discovery/types";
import { RpcError } from "../providers/errors";
import { multicallAt } from "../providers/multicall";
import type { RpcPool } from "../providers/pool";

export type TokenMetadata = { decimals: number; symbol: string | null };
export type TokenReads = { found: Map<Address, TokenMetadata>; unreadable: Address[] };

/** above this a contract's answer is nonsense, not a token's decimals */
const MAX_DECIMALS = 36;
const MAX_SYMBOL_LENGTH = 32;

/**
 * Each token's decimals and symbol, from the token itself. A call that fails beside others proves
 * nothing: an old contract without the function burns all the gas it is given, and the calls after
 * it, or the whole request, then fail for lack of gas. So a request that fails as a whole is split,
 * a token that fails in company is asked again alone, and only one that fails alone is `unreadable`.
 */
export async function readTokenMetadata(
  pool: RpcPool,
  multicall3: Address,
  tokens: readonly Address[],
  at: Readonly<BlockRef>,
): Promise<TokenReads> {
  const reads: TokenReads = { found: new Map(), unreadable: [] };
  const groups: Address[][] = tokens.length > 0 ? [[...tokens]] : [];

  while (groups.length > 0) {
    const group = groups.pop()!;

    if (group.length === 1) {
      const token = group[0]!;
      const metadata = await readAlone(pool, multicall3, token, at);
      if (metadata) reads.found.set(token, metadata);
      else reads.unreadable.push(token);
      continue;
    }

    const answers = await readTogether(pool, multicall3, group, at);
    if (!answers) {
      const middle = Math.ceil(group.length / 2);
      groups.push(group.slice(0, middle), group.slice(middle));
      continue;
    }
    for (const token of group) {
      const metadata = answers.get(token);
      if (metadata) reads.found.set(token, metadata);
      else groups.push([token]);
    }
  }
  return reads;
}

/** The tokens that answered both calls, or nothing when the request failed as a whole. */
async function readTogether(pool: RpcPool, multicall3: Address, group: readonly Address[], at: Readonly<BlockRef>) {
  try {
    const answers = await multicallAt(pool, multicall3, group.flatMap((address) => [
      { address, abi: erc20Abi, functionName: "decimals" },
      { address, abi: erc20Abi, functionName: "symbol" },
    ] as const), at);

    const metadata = new Map<Address, TokenMetadata>();
    group.forEach((token, i) => {
      const decimals = answers[2 * i]!;
      const symbol = answers[2 * i + 1]!;
      if (!isDecimals(decimals.result) || typeof symbol.result !== "string") return;
      metadata.set(token, { decimals: decimals.result, symbol: cleanSymbol(symbol.result) });
    });
    return metadata;
  } catch (error) {
    if (isContractFailure(error)) return undefined;
    throw error;
  }
}

/** Decimals are what a price needs; the symbol is only shown, so a token without one is still read. */
async function readAlone(pool: RpcPool, multicall3: Address, address: Address, at: Readonly<BlockRef>): Promise<TokenMetadata | undefined> {
  try {
    const [decimals, symbol] = await multicallAt(pool, multicall3, [
      { address, abi: erc20Abi, functionName: "decimals" },
      { address, abi: erc20Abi, functionName: "symbol" },
    ] as const, at);
    if (!isDecimals(decimals.result)) return undefined;
    if (symbol.status === "success") return { decimals: decimals.result, symbol: cleanSymbol(symbol.result) };

    // tokens from before the standard settled, MKR for one, answer bytes32
    const [old] = await multicallAt(pool, multicall3, [{ address, abi: erc20Abi_bytes32, functionName: "symbol" }] as const, at);
    return { decimals: decimals.result, symbol: old.status === "success" ? cleanSymbol(hexToString(old.result, { size: 32 })) : null };
  } catch (error) {
    if (isContractFailure(error)) return undefined;
    throw error;
  }
}

/** A budget stop has the same kind, but it is raised by us, so no provider's error is its cause. */
function isContractFailure(error: unknown): boolean {
  return error instanceof RpcError && error.kind === "execution" && error.cause !== undefined;
}

function isDecimals(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_DECIMALS;
}

/** A contract may answer any text: control characters and padding go, and so does an endless name. */
function cleanSymbol(symbol: string): string | null {
  const cleaned = symbol.replace(/\p{C}/gu, "").trim();
  return cleaned === "" ? null : [...cleaned].slice(0, MAX_SYMBOL_LENGTH).join("");
}
