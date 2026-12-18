import { isAddress, isHash, isHex } from "viem";
import type { LogPage } from "./types";

/** One log row of a HyperSync answer as viem's log; throws when a field is missing or malformed. */
export function logFromHyperSync(row: unknown): LogPage["logs"][number] {
  if (typeof row !== "object" || row === null) throw new Error("HyperSync log row is not an object");
  const { address, block_hash, block_number, data, log_index, transaction_hash, transaction_index, removed,
    topic0, topic1, topic2, topic3 } = row as Record<string, unknown>;
  const slots = [topic0, topic1, topic2, topic3];
  const topics = slots.filter((topic) => topic !== null && topic !== undefined);
  if (typeof address !== "string" || !isAddress(address, { strict: false }) ||
    typeof block_hash !== "string" || !isHash(block_hash) ||
    typeof transaction_hash !== "string" || !isHash(transaction_hash) ||
    typeof block_number !== "number" || !Number.isSafeInteger(block_number) || block_number < 0 ||
    typeof log_index !== "number" || !Number.isSafeInteger(log_index) || log_index < 0 ||
    typeof transaction_index !== "number" || !Number.isSafeInteger(transaction_index) || transaction_index < 0 ||
    !isHex(data) || topics.length === 0 || !topics.every((topic) => typeof topic === "string" && isHash(topic)) ||
    // a topic after an empty slot would shift every later topic one place down
    slots.slice(topics.length).some((topic) => topic !== null && topic !== undefined)) {
    throw new Error("HyperSync log row is not a whole mined log");
  }
  return {
    address, blockHash: block_hash, blockNumber: BigInt(block_number), data, logIndex: log_index,
    transactionHash: transaction_hash, transactionIndex: transaction_index, removed: removed === true,
    topics: topics as LogPage["logs"][number]["topics"],
  };
}
