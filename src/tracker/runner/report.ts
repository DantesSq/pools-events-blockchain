import { writeFile } from "node:fs/promises";

/** Writes the JSON run report (serializing bigints as decimal strings) and logs its path. */
export async function writeRunReport(reportPath: string, report: Record<string, unknown>): Promise<void> {
  await writeFile(
    reportPath,
    JSON.stringify(report, (_key, value) => (typeof value === "bigint" ? value.toString() : value), 2) + "\n",
  );
  console.log(`[tracker] report: ${reportPath}`);
}

/** Process exit code matching the stop signal, budget stop, or failure state. */
export function exitCodeOf(stopReason: string | undefined, failure: unknown): number {
  if (stopReason === "SIGINT") return 130;
  if (stopReason === "SIGTERM") return 143;
  return failure || stopReason ? 2 : 0;
}
