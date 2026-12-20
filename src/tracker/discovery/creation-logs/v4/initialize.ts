import { decodeEventLog, type AbiEvent } from "viem";
import { INITIALIZE_EVENT } from "@/pools/v4/core/events";
import { classifyHooks, hookFlags, isDynamicFee } from "@/pools/v4/core/hooks";
import { deriveV4PoolId } from "@/pools/v4/core/pool-id";
import { MAX_SWAP_FEE } from "@/pools/v4/core/swap-math";
import { normalizeAddress, type CreationLog } from "../shared";

export function decodeInitialize(log: CreationLog, event: AbiEvent = INITIALIZE_EVENT) {
  const { args } = decodeEventLog({ abi: [event], data: log.data, topics: log.topics, strict: true });
  const key = checkedPoolKey(args as Record<string, unknown>);
  if (key.poolId !== log.topics[1]) throw new Error("Derived PoolId differs from Initialize id or topics[1]");
  return key;
}

/** A pool key's registry fields, once the key is sound and hashes to the `id` it came with: an `Initialize` log's, or one somebody else read. */
export function checkedPoolKey(values: Record<string, unknown>) {
  const token0 = normalizeAddress(values.currency0);
  const token1 = normalizeAddress(values.currency1);
  const hooks = normalizeAddress(values.hooks);
  const { fee, tickSpacing } = values;
  if (token0 >= token1 || typeof fee !== "number" || !Number.isSafeInteger(fee) || fee < 0 ||
    (fee > MAX_SWAP_FEE && !isDynamicFee(fee)) || typeof tickSpacing !== "number" ||
    !Number.isSafeInteger(tickSpacing) || tickSpacing < 1) throw new Error("Invalid Initialize pool key");
  const poolId = deriveV4PoolId({ currency0: token0, currency1: token1, fee, tickSpacing, hooks });
  if (poolId !== values.id) throw new Error("Derived PoolId differs from Initialize id or topics[1]");
  const flags = hookFlags(hooks);
  const dynamic = isDynamicFee(fee);
  return { poolId, token0, token1, fee, tickSpacing, hooks, hookFlags: flags,
    isDynamicFee: dynamic, hookClass: classifyHooks(flags, dynamic) };
}
