export const runnerUsage = "usage: bun --no-env-file src/main.ts <CHAIN> [--discovery-only] [--once] [--migrate] [--cex-targets | --binance-targets] [--no-v4] [--no-v3] [--publish] --max-requests=<N> --max-seconds=<N>";

export function parseRunnerArgs(args: string[]) {
  const [chain, ...flags] = args;
  if (!chain || new Set(flags).size !== flags.length) throw new Error(runnerUsage);
  let discoveryOnly = false;
  let once = false;
  let migrate = false;
  let cexTargets = false;
  let binanceTargets = false;
  let v4 = true;
  let v3 = true;
  let publish = false;
  const limits = new Map<string, number>();
  for (const flag of flags) {
    if (flag === "--discovery-only") { discoveryOnly = true; continue; }
    if (flag === "--once") { once = true; continue; }
    if (flag === "--migrate") { migrate = true; continue; }
    if (flag === "--cex-targets") { cexTargets = true; continue; }
    if (flag === "--binance-targets") { binanceTargets = true; continue; }
    if (flag === "--no-v4") { v4 = false; continue; }
    if (flag === "--no-v3") { v3 = false; continue; }
    if (flag === "--publish") { publish = true; continue; }
    const match = /^--(max-requests|max-seconds)=([1-9]\d*)$/.exec(flag);
    if (!match || limits.has(match[1]!)) throw new Error(runnerUsage);
    const value = Number(match[2]);
    if (!Number.isSafeInteger(value)) throw new Error("Budget must be a positive safe integer");
    limits.set(match[1]!, value);
  }
  const maxRequests = limits.get("max-requests");
  const maxSeconds = limits.get("max-seconds");
  if (maxRequests === undefined || maxSeconds === undefined || !Number.isSafeInteger(maxSeconds * 1000)) throw new Error(runnerUsage);
  // discovery alone tracks no tokens and no pool state: these flags would do nothing
  if (discoveryOnly && (cexTargets || binanceTargets || !v4 || !v3 || publish)) throw new Error(runnerUsage);
  // Binance's list stands in for cex's where there is no cex Redis; cex already reads Binance
  if (cexTargets && binanceTargets) throw new Error(runnerUsage);
  return { chain, discoveryOnly, once, migrate, cexTargets, binanceTargets, v4: v4 && !discoveryOnly, v3: v3 && !discoveryOnly, publish, maxRequests, maxSeconds };
}
