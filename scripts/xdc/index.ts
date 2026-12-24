import { createPublicClient, http, isAddressEqual, type PublicClient } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { PullBot } from "./bot";
import { Broadcaster } from "./broadcaster";
import { ChainFeed } from "./chain-feed";
import { loadConfig } from "./config";
import { xdc } from "./constants";
import { Notifier } from "./notifier";
import { loadPositions } from "./positions";
import { PublicNodeWatch } from "./public-watch";

const STATUS_EVERY_MS = 30_000;
/** Time for the last Telegram and Pushover messages to leave before the process ends. */
const EXIT_DELAY_MS = 8_000;

function printStatus(bot: PullBot, feed: ChainFeed, publicWatch: PublicNodeWatch): void {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${bot.statusLine()} | ${feed.statusLine()} | ${publicWatch.statusLine()}`);
  void bot.refreshLiquidity();
  if (bot.finished()) {
    console.log("Every position is pulled. Exiting.");
    setTimeout(() => process.exit(0), EXIT_DELAY_MS);
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const account = config.mnemonic ? mnemonicToAccount(config.mnemonic.phrase, { addressIndex: config.mnemonic.addressIndex }) : null;
  // OWNER next to MNEMONIC is a check: a wrong MNEMONIC_INDEX must not sign from another wallet.
  if (account && config.owner && !isAddressEqual(account.address, config.owner)) {
    throw new Error(`MNEMONIC at index ${config.mnemonic!.addressIndex} gives ${account.address}, not OWNER ${config.owner}`);
  }
  const wallet = account?.address ?? config.owner!;
  // cacheTime 0: viem otherwise answers getBlockNumber from a 4-second cache.
  const reader: PublicClient = createPublicClient({ chain: xdc, cacheTime: 0, transport: http(config.rpcUrl, { batch: { wait: 0 }, retryCount: 0, timeout: 4_000 }) });
  const notifier = new Notifier(config);

  console.log(`XDC liquidity puller, ${config.dryRun ? "DRY RUN (nothing is sent)" : "LIVE"}`);
  console.log(`wallet ${wallet}`);
  console.log(`watching senders: ${config.watchedSenders.join(", ")}`);
  if (config.testNoPriceGuard) {
    console.warn("\n*** TEST MODE (TEST_NO_PRICE_GUARD=1): blind pulls carry NO price guard. ***");
    console.warn("*** The next transaction from a watched sender removes every armed position at any price. ***\n");
  }

  const positions = await loadPositions(reader, config, wallet);
  if (positions.length === 0) throw new Error(`No position with liquidity found for ${wallet}`);

  const broadcaster = new Broadcaster(config);
  const silentRoutes = await broadcaster.warmUp();
  if (silentRoutes.length > 0) console.warn(`broadcast routes not answering: ${silentRoutes.join(", ")}`);

  const bot = new PullBot(config, positions, account, reader, broadcaster, notifier);
  await bot.start();
  const feed = new ChainFeed(config, bot);
  await feed.start();
  const publicWatch = new PublicNodeWatch(config, bot);
  publicWatch.start();

  notifier.send(`XDC puller armed${config.dryRun ? " (dry run)" : ""}: ${positions.length} position(s)`, bot.summary());
  setInterval(() => printStatus(bot, feed, publicWatch), STATUS_EVERY_MS);
}

main().catch((error: unknown) => {
  // First line only: viem's full message carries the endpoint URL, key included.
  console.error(`FATAL: ${String(error instanceof Error ? error.message : error).split("\n")[0]}`);
  process.exit(1);
});
