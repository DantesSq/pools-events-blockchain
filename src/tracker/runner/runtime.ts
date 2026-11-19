import type { ChainConfig } from "@/chains/types";
import { createEndpointClient } from "../providers/endpoint-client";
import { RpcError } from "../providers/errors";
import { createRpcPool } from "../providers/pool";

/** Budgets are checked after rate-limit waits and include every batch member and failed attempt. */
export function createRunnerRuntime(config: ChainConfig, limits: { maxRequests: number; maxSeconds: number }) {
  const started = Date.now();
  const controller = new AbortController();
  let sent = 0;
  let reason: "request-budget" | "time-budget" | "SIGINT" | "SIGTERM" | undefined;
  function stop(value: NonNullable<typeof reason>) { reason ??= value; controller.abort(); }
  function check() {
    if (Date.now() - started >= limits.maxSeconds * 1000) stop("time-budget");
    if (sent >= limits.maxRequests) stop("request-budget");
    if (reason) throw new RpcError(`Runner stopped: ${reason}`, { knownKind: "execution", method: "runner" });
  }
  const pool = createRpcPool({ config, createClient: (url, instrument, measured) => createEndpointClient(url, {
    supportsBatch: measured.supportsBatch === true,
    instrument: (method, send) => instrument(method, () => { check(); sent++; return send(); }),
  }) });
  const interrupt = () => stop("SIGINT");
  const terminate = () => stop("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  const timer = setTimeout(() => stop("time-budget"), limits.maxSeconds * 1000);
  timer.unref();
  return {
    pool, check,
    snapshot: () => ({ sent, stopReason: reason, elapsedMs: Date.now() - started }),
    async wait(ms: number) {
      check();
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(wait); controller.signal.removeEventListener("abort", done); resolve(); };
        const wait = setTimeout(done, ms);
        controller.signal.addEventListener("abort", done, { once: true });
        if (controller.signal.aborted) done();
      });
      check();
    },
    close() { clearTimeout(timer); process.off("SIGINT", interrupt); process.off("SIGTERM", terminate); },
  };
}
