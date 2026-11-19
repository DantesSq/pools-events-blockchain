import { toEventSelector, zeroAddress, type Address, type AbiEvent } from "viem";
import type { ChainConfig } from "@/chains/types";
import type { TrackerDb } from "../db/open";
import { getCoverage } from "../db/repositories/coverage";
import { deleteCursor, getCursor, setCursor } from "../db/repositories/cursors";
import { checkMinedCreationLog } from "../discovery/creation-logs/envelope";
import { normalizeAddress } from "../discovery/creation-logs/shared";
import type { CreationLog } from "../discovery/creation-logs/shared";
import type { BlockInterval } from "../logs/intervals";
import type { BlockRef } from "../discovery/types";
import { confirmedPin } from "../discovery/pin";
import { checkPin } from "../logs/canonical";
import type { HeadTracker } from "../logs/head-tracker";
import { findGaps } from "../logs/intervals";
import type { LogPage, LogSource } from "../logs/types";
import type { RpcPool } from "../providers/pool";

/** Shared pin, coverage, and conflict policy for creation-event censuses in a per-chain database. */
export type CensusDefinition<Pool> = {
  streamId: string;
  event: AbiEvent;
  emitterLabel: "factory" | "manager";
  knownEmitters: ReadonlySet<Address>;
  decode: (log: CreationLog) => Pool;
  identity: (pool: Pool) => { emitter: Address; id: string };
  same: (left: Pool, right: Pool) => boolean;
  commit: (db: TrackerDb, page: { streamId: string; range: BlockInterval; pools: readonly Pool[];
    onConflict: (stored: unknown, incoming: Pool) => "skip" | "reject" }) => number;
};

export type CensusResult = {
  status: "completed" | "up-to-date" | "incomplete";
  pin: BlockRef;
  from: bigint;
  resumed: boolean;
  pages: number;
  seen: number;
  inserted: number;
  rejected: number;
};

export type CensusOptions = {
  db: TrackerDb;
  pool: RpcPool;
  logs: LogSource;
  config: Pick<ChainConfig, "chain" | "discoveryConfirmations">;
  fromBlock: bigint;
  onPage?: (progress: { pages: number; seen: number; inserted: number; to: bigint }) => void;
  log?: Pick<Console, "warn">;
  /**
   * The runner's head tracker: the pin and its checks come from the journal, the network only for a
   * height it no longer holds. A reorg during the scan is then caught by the next head poll, which
   * stops the runner when it reaches below the confirmations.
   */
  tracker?: Pick<HeadTracker, "headers">;
};

export async function runCreationCensus<Pool>(options: CensusOptions, definition: CensusDefinition<Pool>): Promise<CensusResult> {
  const { db, pool, logs, config, fromBlock, onPage, log = console, tracker } = options;
  if (logs.chain !== config.chain) throw new Error("Log source belongs to another chain");
  if (fromBlock < 0n) throw new Error("Invalid census start block");
  if (!Number.isSafeInteger(config.discoveryConfirmations) || config.discoveryConfirmations < 0) {
    throw new Error("Invalid census confirmations");
  }
  const { streamId: coverageStream } = definition;
  const pinStream = `${coverageStream}:pin`;

  const parked = getCursor(db, pinStream);
  const pin = parked ?? await confirmedPin(pool, config.discoveryConfirmations, 0n, tracker);
  if (pin.number < fromBlock) throw new Error("Census pin precedes its start block");
  await checkPin(pool, pin, tracker?.headers(), "Census pin");
  const gaps = findGaps(getCoverage(db, coverageStream), { from: fromBlock, to: pin.number });
  if (!parked) setCursor(db, pinStream, pin);
  const result: CensusResult = {
    status: gaps.length ? "completed" : "up-to-date",
    pin, from: gaps[0]?.from ?? fromBlock, resumed: parked !== null,
    pages: 0, seen: 0, inserted: 0, rejected: 0,
  };

  for (const gap of gaps) {
    let next = gap.from;
    while (next <= gap.to) {
      const page = await logs.page({ streamId: coverageStream, shape: "sparse-topic",
        event: definition.event, strict: false, fromBlock: next, toBlock: gap.to });
      if (page.from !== next || page.to < page.from || page.to > gap.to) {
        throw new Error("Census page does not cover the requested prefix");
      }
      const { pools, rejected, invalid } = decodePage(page, pin, definition, log);
      result.pages++;
      result.seen += page.logs.length;
      result.rejected += rejected;
      if (invalid) return { ...result, status: "incomplete" };

      await checkPin(pool, pin, tracker?.headers(), "Census pin");
      const conflicts: Pool[] = [];
      result.inserted += definition.commit(db, {
        streamId: coverageStream, range: { from: page.from, to: page.to }, pools,
        onConflict(_stored, incoming) {
          if (definition.knownEmitters.has(definition.identity(incoming).emitter)) return "reject";
          conflicts.push(incoming);
          return "skip";
        },
      });
      result.rejected += conflicts.length;
      for (const incoming of conflicts) {
        const { emitter, id } = definition.identity(incoming);
        log.warn(`[census] SKIPPED conflicting saved candidate from unknown ${definition.emitterLabel} ${emitter}, pool ${id}; kept original metadata`);
      }
      next = page.to + 1n;
      onPage?.({ pages: result.pages, seen: result.seen, inserted: result.inserted, to: page.to });
    }
  }

  // A crash after the last page still requires pin verification before completing the resumed run.
  await checkPin(pool, pin, tracker?.headers(), "Census pin");
  deleteCursor(db, pinStream);
  return result;
}

function decodePage<Pool>(page: LogPage, pin: BlockRef, definition: CensusDefinition<Pool>, log: Pick<Console, "warn">) {
  const pools: Pool[] = [];
  const candidates = new Map<string, Pool>();
  let rejected = 0;
  // Even skipped unknown events participate in page-integrity checks.
  try { checkPageIntegrity(page, pin, toEventSelector(definition.event)); }
  catch (error) {
    log.warn(`[census] REJECTED page ${page.from}..${page.to}: ${error instanceof Error ? error.message : String(error)}`);
    return { pools, rejected: 1, invalid: true };
  }
  const ordered = [...page.logs].sort((a, b) => a.blockNumber < b.blockNumber ? -1
    : a.blockNumber > b.blockNumber ? 1 : a.logIndex - b.logIndex);
  for (const entry of ordered) {
    const emitter = normalizeAddress(entry.address);
    const known = definition.knownEmitters.has(emitter);
    let creation: Pool;
    try { creation = definition.decode(entry); }
    catch (error) {
      rejected++;
      log.warn(`[census] ${known ? "REJECTED known" : "SKIPPED unknown"} ${definition.emitterLabel} ${emitter}, ` +
        `block ${entry.blockNumber}, ${entry.transactionHash}:${entry.logIndex}: ${error instanceof Error ? error.message : String(error)}`);
      if (known) return { pools, rejected, invalid: true };
      continue;
    }
    const { id } = definition.identity(creation);
    const identity = `${emitter}:${id}`;
    const previous = candidates.get(identity);
    if (previous) {
      const identical = definition.same(previous, creation);
      rejected++;
      log.warn(`[census] ${known ? "REJECTED" : "SKIPPED"} ${identical ? "repeated" : "conflicting"} candidate from ` +
        `${known ? "known" : "unknown"} ${definition.emitterLabel} ${emitter}, pool ${id}, ${entry.transactionHash}:${entry.logIndex}` +
        (known ? `: ${identical ? `Duplicate creation log from known ${definition.emitterLabel}` : "Conflicting candidate token fields"}` : ""));
      if (known) return { pools, rejected, invalid: true };
      continue;
    }
    candidates.set(identity, creation);
    pools.push(creation);
  }
  return { pools, rejected, invalid: false };
}

function checkPageIntegrity(page: LogPage, pin: BlockRef, topic: string): void {
  const positions = new Set<string>();
  const hashes = new Map<bigint, string>();
  for (const entry of page.logs) {
    try {
      checkMinedCreationLog(entry);
      if (entry.blockNumber < page.from || entry.blockNumber > page.to) throw new Error("Log outside its page");
      if (normalizeAddress(entry.address) === zeroAddress) throw new Error("Invalid census factory");
      if (entry.topics[0] !== topic) throw new Error("Log does not match the requested event");
      const position = `${entry.blockNumber}:${entry.logIndex}`;
      if (positions.has(position)) throw new Error("Duplicate creation log");
      const expectedHash = entry.blockNumber === pin.number ? pin.hash : hashes.get(entry.blockNumber);
      if (expectedHash !== undefined && expectedHash !== entry.blockHash) {
        throw new Error("Conflicting hash for a creation block");
      }
      positions.add(position);
      hashes.set(entry.blockNumber, entry.blockHash);
    } catch (error) {
      throw new Error(`${entry.transactionHash}:${entry.logIndex}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
}
