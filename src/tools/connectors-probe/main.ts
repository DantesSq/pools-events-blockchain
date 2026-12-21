import type { Address } from "viem";
import { getChainConfig } from "@/chains";
import type { ChainConfig } from "@/chains/types";
import { BRIDGES_SOURCE_ID, CEX_SOURCE_ID } from "@/sources/types";
import { openTrackerDb } from "@/tracker/db/open";
import { registryDbPath, trackerDbPath } from "@/tracker/db/paths";
import { listTokens } from "@/tracker/db/repositories/tokens";
import type { BlockRef } from "@/tracker/discovery/types";
import type { RpcPool } from "@/tracker/providers/pool";
import { createRunnerRuntime } from "@/tracker/runner/runtime";
import { otherSide, withConnectors, type FamilyPool } from "@/tracker/whitelist/connector-links";
import { countSelectedPools, storedWhitelist } from "../cex-tokens-probe";
import { findCandidates, nativeStablePools, poolKey, targetOf, wrappedNative } from "./candidates";
import { checkpointPrices, sharedCheckpointBlock } from "./checkpoint";
import type { PoolPrice } from "./depth";
import { applyGate } from "./gates";
import { hubValues } from "./hub-values";
import { readPrices } from "./read";
import { reportLines } from "./report";
import { directDepths, hubLinkDepths, routeDepths } from "./routes";
import { appendSaved, loadSaved, type Saved } from "./saved";

const usage = "usage: bun --no-env-file src/tools/connectors-probe/main.ts <CHAIN> [--db=<copy of the database>] [--save=<prices file>] [--skip=<endpoint url>] [--max-requests=<N>] [--max-seconds=<N>]";
const FLOORS = [1_000, 5_000, 10_000, 50_000, 100_000];
const PER_TARGET = [3, 5, 10];
const CHUNK_POOLS = 500;
const CHUNK_PAUSE_MS = 10_000;
const TOLERATED_RATE_LIMITS = 1;
const BANS_THE_IP = "https://rpc.mevblocker.io";
/** below the pool's default of 5: at 5, with 1,000-pool chunks, every endpoint refused (2026-12-09) */
const ENDPOINT_RPS = 2;
const BANS_THE_IP_RPS = 1;
/** an endpoint's refusal can be a whole HTML page */
const MAX_ERROR_LENGTH = 300;

/**
 * What connectors (4d) would add on a chain, to set their gates from data (P1–P3): every token one
 * pool from a target and one from a hub, how deep those routes are at one block, and what each gate
 * would admit. LIVE and read-only: the tracker's database, or a copy of it opened as immutable
 * since nothing writes it, and the chain's endpoints within the budget. Writes nothing but the
 * prices it reads, to `--save` as it goes: a rerun at the same block reads only what is not there,
 * and later questions are answered from the file and not from the chain.
 *
 *   bun --no-env-file src/tools/connectors-probe/main.ts ETH --db=data/ETH-probe.db --save=<file> --skip=https://rpc.mevblocker.io
 */
async function main(args: string[]): Promise<number> {
  const options = parseArgs(args);
  const config = getChainConfig(options.chain);
  const db = options.copy
    ? openTrackerDb(`file:${options.copy}?immutable=1`, { readonly: true })
    : openTrackerDb(trackerDbPath(config.chain), { readonly: true });
  // a copy is one file; on a chain with `separateRegistry` the pools are in the registry's (D82)
  const registry = !options.copy && config.separateRegistry ? openTrackerDb(registryDbPath(config), { readonly: true }) : db;
  const runtime = createRunnerRuntime(pacedConfig(config, options.skip), options);
  try {
    // the tracker on the VPS runs with --cex-targets and --bridge-targets
    const whitelist = storedWhitelist(db, config, [CEX_SOURCE_ID, BRIDGES_SOURCE_ID]);
    const targets = [...whitelist.tokens.values()].filter(({ role, aliasOf }) => role === "target" && !aliasOf).map(({ address }) => address);
    const candidates = findCandidates(registry, config, whitelist);
    // final long before any run, so it is not checked against the chain
    const at = sharedCheckpointBlock(db, config);
    const natives = nativeStablePools(registry, config, whitelist);
    const followed = checkpointPrices(db, config, [...natives, ...candidates.direct], at);
    const saved: Saved = options.save ? await loadSaved(options.save, at) : new Map();
    console.log(`[probe] ${targets.length} targets, ${candidates.connectors.size} candidates; ${natives.length + candidates.direct.length} followed pools from the checkpoint at ${at.number} (${followed.unread} not in it); ${saved.size} pools saved before; reading ${candidates.hubLinks.length} candidates' hub pools`);
    const first = await readPaced(runtime, config, candidates.hubLinks, at, saved, options.save);

    const tokens = listTokens(db, config.chain);
    const decimals = new Map([...tokens].map(([address, { decimals }]) => [address, decimals] as const));
    const { values, nativeUsd } = hubValues(whitelist, decimals, wrappedNative(config), natives, followed.prices);
    const hubLinks = hubLinkDepths(candidates.hubLinks, first.prices, whitelist, values);
    // a candidate below the lowest floor passes no gate, so its target pools are not read
    const probed = new Set([...hubLinks].filter(([, { depthUsd }]) => depthUsd >= FLOORS[0]!).map(([connector]) => connector));
    const targetLinks = candidates.targetLinks.filter((pool) => probed.has(otherSide(pool, whitelist, "target")!));
    const routed = new Set(targetLinks.map((pool) => targetOf(pool, whitelist)));
    console.log(`[probe] reading ${targetLinks.length} target pools of ${probed.size} candidates`);
    const second = await readPaced(runtime, config, targetLinks, at, saved, options.save);

    const prices = new Map([...followed.prices, ...first.prices, ...second.prices]);
    const direct = directDepths(candidates.direct, prices, whitelist, values);
    const routes = routeDepths(targetLinks, prices, whitelist, hubLinks);
    const base = countSelectedPools(registry, config, whitelist);
    const gates = FLOORS.flatMap((floorUsd) => PER_TARGET.map((perTarget) => ({ floorUsd, perTarget }))).map((gate) => {
      const outcome = applyGate(routes, direct, gate);
      const counts = countSelectedPools(registry, config, withConnectors(whitelist, outcome.connectors));
      return { gate, outcome, added: { v2: counts.v2 - base.v2, v3: counts.v3 - base.v3, v4: counts.v4 - base.v4 } };
    });
    const asked = natives.length + candidates.direct.length + candidates.hubLinks.length + targetLinks.length;
    const unread = first.unread + followed.unread + second.unread;
    const lines = reportLines({
      chain: config.chain, block: at.number, requests: runtime.snapshot().sent,
      hubs: [...whitelist.tokens.values()].filter(({ role, aliasOf }) => role === "hub" && !aliasOf).length,
      targets: targets.length, routed: [...routed], candidates, read: asked - unread, unread, nativeUsd, hubLinks, probed: probed.size, direct, routes, gates,
      symbols: new Map<Address, string | null>([...tokens].map(([address, { symbol }]) => [address, symbol])),
    });
    for (const line of lines) console.log(line);
  } finally {
    runtime.close();
    db.close();
    if (registry !== db) registry.close();
  }
  return 0;
}

/**
 * The pools' prices, those not saved yet read in chunks with a pause between them: read back to
 * back, 70,000 pools got the laptop rate-limited by every state endpoint and banned for a while by
 * mevblocker (2026-12-09). Each chunk is saved as it lands, so a stop loses nothing read.
 */
async function readPaced(runtime: ReturnType<typeof createRunnerRuntime>, config: ChainConfig, pools: readonly FamilyPool[], at: Readonly<BlockRef>, saved: Saved, save: string | undefined) {
  const missing = pools.filter((pool) => !saved.has(poolKey(pool)));
  for (let from = 0; from < missing.length; from += CHUNK_POOLS) {
    if (from > 0) await runtime.wait(CHUNK_PAUSE_MS);
    const chunk = missing.slice(from, from + CHUNK_POOLS);
    const { prices } = await readPrices(runtime.pool, config, chunk, at);
    const entries = chunk.map((pool) => [poolKey(pool), prices.get(poolKey(pool)) ?? null] as const);
    for (const [key, price] of entries) saved.set(key, price);
    if (save) await appendSaved(save, entries);
    const refused = refusal(runtime.pool, config);
    if (refused) throw new Error(`stopped after ${from + chunk.length} of ${missing.length} unsaved pools: rate-limited by ${refused}`);
  }
  const prices = new Map<string, PoolPrice>();
  for (const pool of pools) {
    const price = saved.get(poolKey(pool));
    if (price) prices.set(poolKey(pool), price);
  }
  return { prices, unread: pools.length - prices.size };
}

/** The chain's endpoints at the probe's pace, less the one skipped. */
function pacedConfig(config: ChainConfig, skip: string | undefined): ChainConfig {
  if (skip && !config.rpcs.some(({ url }) => url === skip)) throw new Error(`${config.chain} has no endpoint ${skip}`);
  const rpcs = config.rpcs
    .filter(({ url }) => url !== skip)
    .map((rpc) => ({ ...rpc, maxRequestsPerSecond: rpc.url === BANS_THE_IP ? BANS_THE_IP_RPS : ENDPOINT_RPS }));
  return { ...config, rpcs };
}

/**
 * When the probe stops: once every state endpoint in use refuses, or mevblocker does at all, since
 * its Cloudflare bans the IP. One endpoint refusing is left to the pool's growing cooldown while the
 * others carry on: drpc's free tier refused every ~3,000 pools while blastapi kept answering
 * (2026-12-09). The refusing endpoints are named, or none when the probe carries on.
 */
function refusal(pool: RpcPool, config: ChainConfig): string | undefined {
  const state = new Set(config.rpcs.filter(({ roles }) => roles.includes("state")).map(({ url }) => url));
  const used = pool.stats().filter(({ url }) => state.has(url));
  const refusing = used
    .filter(({ url, errorsByKind }) => (errorsByKind["rate-limited"] ?? 0) > (url === BANS_THE_IP ? 0 : TOLERATED_RATE_LIMITS))
    .map(({ url }) => url);
  const stop = refusing.includes(BANS_THE_IP) || (refusing.length > 0 && refusing.length === used.length);
  return stop ? refusing.join(", ") : undefined;
}

function parseArgs(args: string[]): { chain: string; copy?: string; save?: string; skip?: string; maxRequests: number; maxSeconds: number } {
  const [chain, ...flags] = args;
  if (!chain || chain.startsWith("--")) throw new Error(usage);
  const paths: { copy?: string; save?: string; skip?: string } = {};
  let maxRequests = 2_000;
  let maxSeconds = 1_800;
  for (const flag of flags) {
    const match = /^--(db|save|skip|max-requests|max-seconds)=(.+)$/.exec(flag);
    if (!match) throw new Error(usage);
    const [, name, value] = match as unknown as [string, string, string];
    if (name === "db") { paths.copy = value; continue; }
    if (name === "save" || name === "skip") { paths[name] = value; continue; }
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 1) throw new Error(usage);
    if (name === "max-requests") maxRequests = number;
    else maxSeconds = number;
  }
  return { chain, ...paths, maxRequests, maxSeconds };
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error((error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH)); process.exitCode = 1; }
}
