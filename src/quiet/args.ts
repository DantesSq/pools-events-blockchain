import { parseRunnerArgs, runnerUsage } from "@/tracker/runner/args";
import { quietChain } from "./chains";

export const quietUsage = [
  "usage: bun --no-env-file src/quiet/main.ts <CHAIN> [<CHAIN> ...] [flags of src/main.ts] --max-requests=N --max-seconds=N",
  "  the chains must be quiet chains (src/quiet/chains.ts); every flag and both budgets apply to EACH chain",
].join("\n");

/** The chains come first; everything from the first flag on is handed to each chain's run as `src/main.ts` would take it. */
export function parseQuietArgs(args: string[]): { chains: string[]; flags: string[] } {
  const firstFlag = args.findIndex((arg) => arg.startsWith("--"));
  const chains = firstFlag === -1 ? args : args.slice(0, firstFlag);
  const flags = firstFlag === -1 ? [] : args.slice(firstFlag);
  if (chains.length === 0 || new Set(chains).size !== chains.length || flags.some((flag) => !flag.startsWith("--"))) throw new Error(quietUsage);
  for (const chain of chains) {
    quietChain(chain);
    try {
      parseRunnerArgs([chain, ...flags]);
    } catch (error) {
      throw error instanceof Error && error.message === runnerUsage ? new Error(quietUsage) : error;
    }
  }
  return { chains, flags };
}
