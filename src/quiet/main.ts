import { parseQuietArgs, quietUsage } from "./args";
import { QuietHost } from "./host";
import { runQuietChain } from "./run-chain";

/**
 * The quiet chains' runner, beside `src/main.ts` and not in it: the chains read every block (ETH,
 * BSC, Base, Polygon, Arbitrum) run on that file and on nothing here. This one reads each of its
 * chains every `pollIntervalMs` (`chains.ts`) through `IntervalRead`, several chains in one
 * process (`QuietHost`). It imports the tracker's building blocks and changes none of them.
 */
export async function main(args: string[]): Promise<number> {
  if (args.length === 1 && args[0] === "--help") { console.log(quietUsage); return 0; }
  const { chains, flags } = parseQuietArgs(args);
  // each chain's run listens for SIGINT and SIGTERM itself, and Node warns above 10 listeners
  process.setMaxListeners(Math.max(process.getMaxListeners(), chains.length + 10));
  const host = new QuietHost({ chains, flags, runChain: runQuietChain });
  const stop = () => host.stop();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    return await host.run();
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
