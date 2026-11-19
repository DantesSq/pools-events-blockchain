import type { ChainConfig } from "@/chains/types";
import type { NormalizedChain } from "@/types/chains";
import { RpcError } from "../providers/errors";
import type { RpcPool } from "../providers/pool";
import { createAdaptiveGetLogs, type LogRangeRequest, type PrepareLogPage } from "./get-logs";
import type { LogPage, LogSource } from "./types";

export class RangeLogSource implements LogSource {
  readonly chain: NormalizedChain;
  private readonly getLogsPage: ReturnType<typeof createAdaptiveGetLogs>;

  constructor(options: { pool: RpcPool; config: Pick<ChainConfig, "chain" | "getLogs">; preparePage?: PrepareLogPage }) {
    this.chain = options.config.chain;
    this.getLogsPage = createAdaptiveGetLogs(options.pool, options.config.getLogs, options.preparePage);
  }

  async page(request: LogRangeRequest): Promise<LogPage> {
    if (request.fromBlock < 0n || request.toBlock < request.fromBlock) {
      throw new RpcError("Invalid block interval", { method: "eth_getLogs", knownKind: "invalid-request" });
    }
    const page = await this.getLogsPage(request);
    if (page.from !== request.fromBlock || page.to < request.fromBlock || page.to > request.toBlock) {
      throw new RpcError("Log page does not cover the requested prefix", { method: "eth_getLogs", knownKind: "invalid-request" });
    }
    // Empty pages still cover blocks; only the consumer can commit that progress durably.
    return page;
  }
}
