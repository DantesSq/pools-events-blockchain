/**
 * Classifies an RPC failure by WHO HAS TO REACT:
 *
 *   the caller adapts the request     range-too-wide, too-many-results
 *   the caller stops the stream      stuck-stream
 *   the caller fixes the request     invalid-request
 *   the caller retries next poll     head-moved
 *   failover, then a fresh head poll journal-mismatch
 *   the caller already has its answer execution   (a revert is identical on every endpoint)
 *   the pool tries another endpoint   everything else
 *
 * Providers agree on nothing here — one condition arrives as different codes, sentences or HTTP
 * statuses, and -32005 means "too many results" on one provider and "rate limited" on another.
 * So the MESSAGE is read first, the code second. Tests separate observed provider messages
 * from generic failure variants.
 */
export type RpcErrorKind =
  | "range-too-wide"
  | "too-many-results"
  | "stuck-stream"
  | "timeout"
  | "rate-limited"
  | "no-archive"
  | "unsupported"
  | "behind-head"
  | "head-moved"
  | "journal-mismatch"
  | "invalid-response"
  | "invalid-request"
  | "execution"
  | "transient";

export const CALLER_HANDLED_KINDS: readonly RpcErrorKind[] = ["range-too-wide", "too-many-results", "stuck-stream", "head-moved", "invalid-request", "execution"];

export interface BlockSpan {
  from: bigint;
  to: bigint;
}

export class RpcError extends Error {
  readonly kind: RpcErrorKind;
  readonly code?: number;
  readonly httpStatus?: number;
  readonly providerStatedMaxRange?: number;
  readonly providerSuggestedSpan?: BlockSpan;

  constructor(
    message: string,
    request: { method: string; code?: number; httpStatus?: number; knownKind?: RpcErrorKind; cause?: unknown }
  ) {
    // `cause` keeps viem's own error reachable — e.g. the decoded revert reason of a readContract
    super(message, { cause: request.cause });
    this.name = "RpcError";
    this.code = request.code;
    this.httpStatus = request.httpStatus;

    const classified: Classification = request.knownKind ? { kind: request.knownKind } : classify(message, request);
    this.kind = classified.kind;
    this.providerStatedMaxRange = classified.providerStatedMaxRange;
    this.providerSuggestedSpan = classified.providerSuggestedSpan;
  }
}

interface Classification {
  kind: RpcErrorKind;
  providerStatedMaxRange?: number;
  providerSuggestedSpan?: BlockSpan;
}

function classify(
  message: string,
  request: { method: string; code?: number; httpStatus?: number }
): Classification {
  const text = message.toLowerCase();

  if (request.httpStatus === 429 || /rate limit|too many requests|request limit|capacity exceeded/.test(text)) {
    return { kind: "rate-limited" };
  }

  if (request.httpStatus === 408 || request.httpStatus === 504 || /timed?\s*out|timeout|deadline exceeded/.test(text)) {
    return { kind: "timeout" };
  }

  // Checked before the range patterns: flashbots says "block RANGE extends beyond current head
  // block", which mentions a range and means the backend is lagging.
  if (/beyond current head|block not found|unknown block|header not found|missing block/.test(text)) {
    return { kind: "behind-head" };
  }

  if (/more than [\d,]+ results|response[\s-]+size|(?:response|result|payload).{0,40}(?:too[\s-]+large|too[\s-]+big)|too many (logs|results)/.test(text)) {
    // mevblocker: "…Try with this block range [0x18CEDA9, 0x18CF12B]."
    const span = /\[\s*(0x[0-9a-f]+)\s*,\s*(0x[0-9a-f]+)\s*\]/i.exec(message);
    return {
      kind: "too-many-results",
      providerSuggestedSpan: span ? { from: BigInt(span[1]!), to: BigInt(span[2]!) } : undefined,
    };
  }

  // blastapi: "…up to a 10 block range…"    1rpc: "eth_getLogs is limited to 0 - 50 blocks range"
  const statedCap = /up to an? ([\d,]+) block range/.exec(text) ?? /limited to \d+ - ([\d,]+) blocks/.exec(text);
  if (statedCap) {
    return { kind: "range-too-wide", providerStatedMaxRange: Number(statedCap[1]!.replace(/,/g, "")) };
  }
  if (/block range|range (is )?too (large|wide|big)|max(imum)? (block )?range/.test(text)) {
    return { kind: "range-too-wide" };
  }

  // publicnode words pruning as "Archive requests require a personal token" under -32602, so this
  // must run before anything keyed on that code.
  if (/missing trie node|historical state|archive|pruned|most recent \d+ blocks only/.test(text)) return { kind: "no-archive" };

  if (request.code === 3 || /execution reverted|invalid opcode|out of gas/.test(text)) {
    return { kind: "execution" };
  }

  // drpc also returned this for a single block in the 3b live test; it cannot establish a range cap.
  if (/can't route|cannot route|no suitable provider/.test(text)) {
    return { kind: "transient" };
  }

  // 401/403/410 without a more specific message above: the endpoint will not serve this to us at
  // all (1rpc answers getLogs-by-hash with 410 Gone). Retrying or benching it helps nobody.
  if (request.httpStatus === 401 || request.httpStatus === 403 || request.httpStatus === 410) {
    return { kind: "unsupported" };
  }

  // publicnode -32701: "Please specify an address in your request" — topic-only filters refused
  if (request.code === -32601 || /specify an address|method not found|not supported|unsupported/.test(text)) {
    return { kind: "unsupported" };
  }

  return { kind: "transient" };
}
