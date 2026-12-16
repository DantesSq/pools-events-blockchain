import type { AbiEvent, GetLogsParameters, UnionOmit } from "viem";
import type { ChainConfig, RpcCapabilities } from "@/chains/types";
import { toRpcError } from "../providers/endpoint-client";
import { RpcError } from "../providers/errors";
import type { RpcPool } from "../providers/pool";
import type { BlockInterval } from "./intervals";
import { createRangeController, type LogFilterShape } from "./range-controller";
import type { BlockHeader, LogPage } from "./types";

export type LogRangeRequest = GetLogsParameters<AbiEvent, readonly AbiEvent[], false, bigint, bigint> & {
  fromBlock: bigint;
  toBlock: bigint;
  blockHash?: never;
  streamId: string;
  shape: LogFilterShape;
};

export type PrepareLogPage = (page: LogPage, expected: BlockInterval) => LogPage["logs"];

/** the filter part of a request — what stays the same whether a block range or one hash is asked for */
export type LogFilter = UnionOmit<LogRangeRequest, "fromBlock" | "toBlock" | "blockHash" | "streamId" | "shape">;

function prepare(page: LogPage, expected: BlockInterval, preparePage?: PrepareLogPage): LogPage {
  if (!preparePage) return page;
  try {
    return { ...page, logs: preparePage(page, expected) };
  } catch (error) {
    if (error instanceof RpcError) throw error;
    // An unexpected exception in local preparation is not evidence of a bad endpoint.
    throw new RpcError("Log page preparation failed", { method: "eth_getLogs", knownKind: "invalid-request", cause: error });
  }
}

/**
 * One block's logs by its hash: the answer is for exactly this block on exactly this fork, or an
 * error. An endpoint that does not know the hash fails over; one that answers with logs of
 * another block is rejected as an invalid response.
 */
export function createGetLogsByBlockHash(pool: RpcPool, preparePage?: PrepareLogPage) {
  return function getLogsAt(block: BlockHeader, filter: LogFilter): Promise<LogPage> {
    return pool.use({ role: "block-logs", accepts: (measured) => measured.supportsLogsByBlockHash }, async (client) => {
      const logs = await client.getLogs({ ...filter, blockHash: block.hash });
      for (const log of logs) {
        if (log.blockHash.toLowerCase() !== block.hash.toLowerCase() || log.blockNumber !== block.number) {
          throw new RpcError("Log does not belong to the requested block", { method: "eth_getLogs", knownKind: "invalid-response" });
        }
      }
      const span = { from: block.number, to: block.number };
      return prepare({ ...span, logs }, span, preparePage);
    });
  };
}

function measuredRange(measured: RpcCapabilities, shape: LogFilterShape): number {
  switch (shape) {
    case "address": return measured.maxLogsRangeByAddress;
    case "sparse-topic": return measured.maxLogsRangeBySparseTopic;
    case "dense-topic": return measured.maxLogsRangeByDenseTopic;
  }
}

export function createAdaptiveGetLogs(pool: RpcPool, config: ChainConfig["getLogs"], preparePage?: PrepareLogPage) {
  const controller = createRangeController(config);

  return async function getLogsPage(request: LogRangeRequest) {
    const { shape, streamId, ...parameters } = request;
    if (!streamId.trim()) throw new RpcError("Log stream ID must not be empty", { method: "eth_getLogs", knownKind: "invalid-request" });
    if (request.fromBlock < 0n || request.toBlock < request.fromBlock) {
      throw new RpcError("Invalid block interval", { method: "eth_getLogs", knownKind: "invalid-request" });
    }
    const hasAddress = Array.isArray(request.address) ? request.address.length > 0 : request.address !== undefined;
    if ((shape === "address") !== hasAddress) {
      throw new RpcError("Log filter does not match its measured shape", { method: "eth_getLogs", knownKind: "invalid-request" });
    }
    if (!hasAddress && !request.event && !request.events?.length) {
      throw new RpcError("Topic-only log requests need an event", { method: "eth_getLogs", knownKind: "invalid-request" });
    }

    return pool.use({
      role: "logs",
      accepts: (measured) => {
        const range = measuredRange(measured, shape);
        return Number.isSafeInteger(range) && range >= config.minUsefulRange;
      },
    }, async (client, endpoint) => {
      for (;;) {
        const span = controller.next(endpoint.url, streamId, shape, endpoint.measured, {
          from: request.fromBlock,
          to: request.toBlock,
        });
        try {
          // Await both answers even on failure, so a retry cannot overlap a pending batch member.
          const [logs, head] = await endpoint.together(2, () => Promise.allSettled([
            client.getLogs({ ...parameters, fromBlock: span.from, toBlock: span.to }),
            client.getBlockNumber({ cacheTime: 0 }),
          ]));
          if (logs.status === "rejected") {
            const error = toRpcError(logs.reason, "eth_getLogs");
            if (error.kind === "timeout") throw error;
          }
          if (head.status === "rejected") throw toRpcError(head.reason, "eth_blockNumber");
          // A shared HTTP batch does not guarantee a shared backend or prove log completeness.
          if (head.value < span.to) {
            throw new RpcError(`Log endpoint head ${head.value} is below requested block ${span.to}`, {
              method: "eth_getLogs",
              knownKind: "behind-head",
            });
          }
          if (logs.status === "rejected") throw toRpcError(logs.reason, "eth_getLogs");
          const page = prepare({ ...span, logs: logs.value }, { from: request.fromBlock, to: request.toBlock }, preparePage);
          controller.succeeded(endpoint.url, streamId, shape, endpoint.measured, span);
          return page;
        } catch (error) {
          controller.failed(endpoint.url, streamId, shape, endpoint.measured, span, toRpcError(error));
        }
      }
    });
  };
}
