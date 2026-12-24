  import { writeFile } from "node:fs/promises";

export async function writeRunReport(reportPath: string, report: Record<string, unknown>): Promise<void> {
  await writeFile(
    reportPath,
    JSON.stringify(report, (_key, value) => (typeof value === "bigint" ? value.toString() : value), 2) + "\n",
  );
  console.log(`[tracker] report: ${reportPath}`);
}

export function exitCodeOf(stopReason: string | undefined, failure: unknown): number {
  if (stopReason === "SIGINT") return 130;
  if (stopReason === "SIGTERM") return 143;
  return failure || stopReason ? 2 : 0;
}
