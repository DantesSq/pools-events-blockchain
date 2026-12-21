import { getChainConfig } from "@/chains";
import { dexRedisUrl } from "@/redis/connection";
import { registryDbPath } from "@/tracker/db/paths";
import { ChainWatch } from "./chain-watch";
import { readCoverage } from "./coverage";
import { expectedStreams } from "./expected";
import { HeadReader } from "./heads";
import { sendTelegram } from "./telegram";
import { Watcher } from "./watcher";

export const watcherUsage = "usage: bun --no-env-file src/watcher/main.ts <CHAIN> [<CHAIN>...], with TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in the environment";

const CHECK_EVERY_MS = 15_000;
/** a problem is told once it has lasted this long */
const HOLD_MS = 120_000;
const REMIND_EVERY_MS = 30 * 60_000;
const DAILY_HOUR_UTC = 9;
const TELEGRAM_TIMEOUT_MS = 10_000;
/** blocks past discovery's confirmations before a deployment counts as stopped: two minutes of ETH; a chain with faster blocks sets `discoverySlackBlocks` */
const DISCOVERY_SLACK_BLOCKS = 10;

/**
 * Watches the trackers of the chains named, from outside them: their head records in Redis and
 * their discovery coverage in `registryDbPath`'s file, both read only. Problems go to Telegram.
 */
export async function main(args: string[]): Promise<number> {
  if (args.length === 0 || args.includes("--help") || new Set(args).size !== args.length) {
    console.log(watcherUsage);
    return args.includes("--help") ? 0 : 1;
  }
  const configs = args.map(getChainConfig);
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    console.error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set (deploy/README.md, the watcher)");
    return 1;
  }
  const startedAt = Date.now();
  const heads = new HeadReader(dexRedisUrl());
  const watcher = new Watcher({
    chains: configs.map((config) => new ChainWatch({
      chain: config.chain, streams: expectedStreams(config.chain),
      allowedLag: config.discoveryConfirmations + (config.discoverySlackBlocks ?? DISCOVERY_SLACK_BLOCKS),
      holdMs: HOLD_MS, remindEveryMs: REMIND_EVERY_MS, startedAt,
    })),
    sources: { heads, coverage: (chain) => readCoverage(registryDbPath(getChainConfig(chain)), chain) },
    send: (text) => sendTelegram({ token, chatId }, text, { timeoutMs: TELEGRAM_TIMEOUT_MS }),
    holdMs: HOLD_MS,
    dailyHourUtc: DAILY_HOUR_UTC,
  });
  console.log(`[watcher] watching ${configs.map(({ chain }) => chain).join(", ")} every ${CHECK_EVERY_MS / 1000} s`);

  let running = true;
  const stopped = Promise.withResolvers<void>();
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { running = false; stopped.resolve(); });
  while (running) {
    await watcher.tick();
    await Promise.race([Bun.sleep(CHECK_EVERY_MS), stopped.promise]);
  }
  heads.close();
  return 0;
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
