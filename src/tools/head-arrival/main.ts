import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { toEventSelector, type AbiEvent, type Hex } from "viem";
import { getChainConfig } from "@/chains";
import type { ChainConfig, RpcRole } from "@/chains/types";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { POOL_STATE_EVENTS } from "@/pools/v4/core/events";
import { v3StateEvents } from "@/tracker/v3/state/decode-log";
import { HeadSocket, ViemReads } from "./endpoints";
import { HeadArrivalProbe, type SlotRecord } from "./probe";
import { summaryLines } from "./summary";

const usage = "usage: bun --no-env-file src/tools/head-arrival/main.ts <CHAIN> --slots=<N> [--push=<wss url>] [--push-only] [--skip=<endpoint url>] [--max-requests=<N>] | --summarize=<saved .jsonl>";
const BANS_THE_IP = ["https://rpc.mevblocker.io"];
const DEFAULT_MAX_REQUESTS = 4_000;

type Options = { chain: string; slots: number; push?: string; pushOnly: boolean; skip: string[]; maxRequests: number };

/**
 * When a new block reaches the endpoints, to set `headPollDelayMs` from a measurement (D51): for
 * each slot, when the head endpoint has the block (pushed, and asked once a second), when a second
 * endpoint confirms it, and when its logs are complete. LIVE and read-only; opens no database and
 * no Redis. One line per block goes to `data/head-arrival.<CHAIN>.<time>.jsonl` as it lands.
 *
 *   bun --no-env-file src/tools/head-arrival/main.ts ETH --slots=50 --push=wss://ethereum-rpc.publicnode.com
 */
async function main(args: string[]): Promise<number> {
  const saved = args.find((arg) => arg.startsWith("--summarize="))?.slice("--summarize=".length);
  if (saved) {
    const records = (await readFile(saved, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as SlotRecord);
    console.log(summaryLines(records).join("\n"));
    return 0;
  }
  const options = parseArgs(args);
  const config = getChainConfig(options.chain);
  const events = stateEvents(config);
  const [head, confirm] = endpointsFor(config, "head", options.skip).map((url) => new ViemReads(url, events));
  const logs = endpointsFor(config, "block-logs", options.skip).slice(0, 2).map((url) => new ViemReads(url, events));
  // the second where it may be asked: the first one's early answer is then compared with another endpoint's
  const later = logs.findLast(({ url }) => !BANS_THE_IP.includes(url));
  if (!head || !confirm || !later) throw new Error(`${config.chain} needs two head endpoints and a logs endpoint that does not ban`);

  const path = `data/head-arrival.${config.chain}.${new Date().toISOString().replace(/[:.]/g, "-")}`;
  await mkdir("data", { recursive: true });
  const records: SlotRecord[] = [];
  const socket = options.push ? new HeadSocket(options.push) : undefined;
  await socket?.open();
  console.log(`[head-arrival] ${config.chain}: head ${head.url}, confirmed on ${confirm.url}, logs on ${logs.map(({ url }) => url).join(" and ")}, compared with a later read on ${later.url}`);
  const probe = new HeadArrivalProbe({
    blockTimeMs: config.blockTimeMs, slots: options.slots, maxRequests: options.maxRequests,
    head, confirm, logs, later, push: socket, pushOnly: options.pushOnly, bansTheIp: BANS_THE_IP,
    save: async (record) => {
      records.push(record);
      await appendFile(`${path}.jsonl`, JSON.stringify(record) + "\n");
      if (records.length % 10 === 0) console.log(`[head-arrival] ${records.length}/${options.slots} slots, ${probe.requests()} requests`);
    },
  });
  try {
    await probe.run((await head.latest()).timestampMs);
  } finally {
    socket?.stop();
    const lines = [...summaryLines(records), `${probe.requests() + 1} requests`];
    await writeFile(`${path}.txt`, lines.join("\n") + "\n");
    console.log([...lines, `saved: ${path}.jsonl and .txt`].join("\n"));
  }
  return 0;
}

/** The events the runner reads a new block for, by topic alone, as its shared read does (D55). */
function stateEvents(config: ChainConfig): AbiEvent[] {
  const events = new Map<Hex, AbiEvent>();
  for (const event of [UNIV2_SYNC_EVENT, ...v3StateEvents(config.chain).events, ...POOL_STATE_EVENTS] as AbiEvent[]) events.set(toEventSelector(event), event);
  return [...events.values()];
}

/** In the runner's order. */
function endpointsFor(config: ChainConfig, role: RpcRole, skip: readonly string[]): string[] {
  return config.rpcs
    .filter(({ url, roles, measured }) => roles.includes(role) && !skip.includes(url) && (role !== "block-logs" || measured.supportsLogsByBlockHash))
    .map(({ url }) => url);
}

function parseArgs(args: string[]): Options {
  const [chain, ...flags] = args;
  if (!chain || chain.startsWith("--")) throw new Error(usage);
  const options: Options = { chain, slots: 0, pushOnly: false, skip: [], maxRequests: DEFAULT_MAX_REQUESTS };
  for (const flag of flags) {
    const [name, value = ""] = flag.split(/=(.*)/s);
    if (name === "--slots") options.slots = Number(value);
    else if (name === "--push") options.push = value;
    else if (name === "--push-only") options.pushOnly = true;
    else if (name === "--skip") options.skip.push(value);
    else if (name === "--max-requests") options.maxRequests = Number(value);
    else throw new Error(`unknown argument ${flag}\n${usage}`);
  }
  if (!Number.isSafeInteger(options.slots) || options.slots < 1) throw new Error(`--slots must be a positive number\n${usage}`);
  if (!Number.isSafeInteger(options.maxRequests) || options.maxRequests < 1) throw new Error(`--max-requests must be a positive number\n${usage}`);
  if (options.push !== undefined && !options.push.startsWith("wss://")) throw new Error(`--push takes a wss:// url\n${usage}`);
  if (options.pushOnly && !options.push) throw new Error(`--push-only needs --push\n${usage}`);
  return options;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
