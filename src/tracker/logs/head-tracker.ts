import type { Hash } from "viem";
import type { ChainConfig } from "@/chains/types";
import type { NormalizedChain } from "@/types/chains";
import { RpcError } from "../providers/errors";
import type { RpcPool } from "../providers/pool";
import type { BlockHeader, HeadUpdate } from "./types";

function headerFrom(block: { number: bigint | null; hash: Hash | null; parentHash: Hash; timestamp?: bigint }, method: string): BlockHeader {
  if (block.number === null || block.hash === null || block.number < 0n) {
    throw new RpcError("Head request did not return a mined block", { method, knownKind: "behind-head" });
  }
  return Object.freeze({ number: block.number, hash: block.hash, parentHash: block.parentHash, timestamp: block.timestamp });
}

export class HeadTracker {
  readonly chain: NormalizedChain;
  private readonly pool: RpcPool;
  private readonly depth: number;
  private readonly capacity: number;
  private journal: BlockHeader[] = [];
  private pending: Promise<HeadUpdate> | undefined;
  private lowerHeadConfirmation: BlockHeader | undefined;

  constructor(options: { pool: RpcPool; config: Pick<ChainConfig, "chain" | "reorgDepth"> }) {
    const depth = options.config.reorgDepth;
    if (!Number.isSafeInteger(depth) || depth < 1 || depth >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Invalid reorg depth");
    }
    this.chain = options.config.chain;
    this.pool = options.pool;
    this.depth = depth;
    this.capacity = depth + 1;
  }

  headers(): readonly BlockHeader[] {
    return this.journal.slice();
  }

  poll(): Promise<HeadUpdate> {
    // Timer and future header notifications must not mutate the journal concurrently.
    if (this.pending) return this.pending;
    const operation = this.update();
    this.pending = operation;
    void operation.then(
      () => { this.pending = undefined; },
      () => { this.pending = undefined; this.lowerHeadConfirmation = undefined; }
    );
    return operation;
  }

  /** A parent the journal already holds costs no request: a hash commits to its whole header. */
  private async parentOf(child: BlockHeader): Promise<BlockHeader> {
    const journaled = this.journal.find((header) => header.hash === child.parentHash);
    if (journaled) {
      if (journaled.number + 1n !== child.number) {
        throw new RpcError("Parent header does not link to its child", { method: "eth_getBlockByNumber", knownKind: "behind-head" });
      }
      return journaled;
    }
    return this.pool.use({ role: "head" }, async (client) => {
      const parent = headerFrom(await client.getBlock({ blockHash: child.parentHash, includeTransactions: false }), "eth_getBlockByHash");
      if (parent.hash !== child.parentHash || parent.number + 1n !== child.number) {
        throw new RpcError("Parent header does not link to its child", { method: "eth_getBlockByHash", knownKind: "behind-head" });
      }
      return parent;
    });
  }

  private async headerAt(number: bigint, exclude: readonly string[], expected?: BlockHeader): Promise<BlockHeader> {
    return this.pool.use({ role: "head", exclude }, async (client) => {
      const header = headerFrom(await client.getBlock({ blockNumber: number, includeTransactions: false }), "eth_getBlockByNumber");
      if (header.number !== number) {
        throw new RpcError("Endpoint returned a different block number", { method: "eth_getBlockByNumber", knownKind: "behind-head" });
      }
      if (expected && header.hash !== expected.hash) {
        throw new RpcError("Observed block is no longer canonical", { method: "eth_getBlockByNumber", knownKind: "head-moved" });
      }
      if (expected && header.parentHash !== expected.parentHash) {
        throw new RpcError("Block hash has inconsistent header fields", { method: "eth_getBlockByNumber", knownKind: "behind-head" });
      }
      return header;
    });
  }

  private async rebuild(head: BlockHeader): Promise<BlockHeader[]> {
    const rebuilt = [head];
    let cursor = head;
    while (rebuilt.length < this.capacity && cursor.number > 0n) {
      cursor = await this.parentOf(cursor);
      rebuilt.push(cursor);
    }
    return rebuilt.reverse();
  }

  private async commitBranch(
    observed: BlockHeader,
    ancestorIndex: number,
    added: BlockHeader[],
    candidate: BlockHeader[],
    exclude: readonly string[],
    confirmation: BlockHeader | undefined
  ): Promise<HeadUpdate> {
    const previous = this.journal.at(-1)!;
    const ancestor = this.journal[ancestorIndex]!;
    const removed = this.journal.slice(ancestorIndex + 1).reverse();
    const range = { from: ancestor.number + 1n, to: observed.number };
    await this.headerAt(observed.number, exclude, observed);
    if (observed.number < previous.number && (
      !confirmation || confirmation.hash !== observed.hash || confirmation.number !== observed.number || confirmation.parentHash !== observed.parentHash
    )) {
      this.lowerHeadConfirmation = observed;
      return { kind: "pending-confirmation", head: previous, observed };
    }
    // Readers may fail or the head may change while the candidate is built; publish only after verification.
    this.journal = candidate.slice(-this.capacity);
    return removed.length === 0
      ? { kind: "advanced", previous, head: observed, range }
      : { kind: "reorg", previous, head: observed, ancestor, range, removed, added };
  }

  private async update(): Promise<HeadUpdate> {
    const confirmation = this.lowerHeadConfirmation;
    this.lowerHeadConfirmation = undefined;
    const { observed, exclude } = await this.pool.use({ role: "head" }, async (client, endpoint) => ({
      observed: headerFrom(await client.getBlock({ blockTag: "latest", includeTransactions: false }), "eth_getBlockByNumber"),
      exclude: endpoint.eligibleEndpointCount > 1 ? [endpoint.url] : [],
    }));
    const previous = this.journal.at(-1);

    if (!previous) {
      const initial = await this.rebuild(observed);
      await this.headerAt(observed.number, exclude, observed);
      this.journal = initial;
      return { kind: "initialized", head: observed };
    }

    if (observed.number < previous.number) {
      const retained = this.journal.find((header) => header.number === observed.number);
      // A lower height alone is not proof of a fork, including a head older than the retained window.
      if (!retained || retained.hash === observed.hash) {
        if (retained && retained.parentHash !== observed.parentHash) {
          throw new RpcError("Head hash has inconsistent header fields", { method: "eth_getBlockByNumber", knownKind: "behind-head" });
        }
        return { kind: "behind", head: previous, observed };
      }
    }
    if (observed.hash === previous.hash) {
      if (observed.number !== previous.number || observed.parentHash !== previous.parentHash) {
        throw new RpcError("Head hash has inconsistent header fields", { method: "eth_getBlockByNumber", knownKind: "behind-head" });
      }
      return { kind: "unchanged", head: previous };
    }
    if (observed.number - previous.number > BigInt(this.depth)) {
      // Check retained heights instead of walking every block in an arbitrarily long catch-up gap.
      for (let index = this.journal.length - 1; index >= 0; index--) {
        const retained = this.journal[index]!;
        const canonical = await this.headerAt(retained.number, exclude);
        if (canonical.hash !== retained.hash) continue;
        if (canonical.parentHash !== retained.parentHash) {
          throw new RpcError("Ancestor hash has inconsistent header fields", { method: "eth_getBlockByNumber", knownKind: "behind-head" });
        }
        const candidate = await this.rebuild(observed);
        await this.headerAt(retained.number, exclude, retained);
        return this.commitBranch(observed, index, candidate.filter((header) => header.number > retained.number), candidate, exclude, confirmation);
      }
      await this.headerAt(observed.number, exclude, observed);
      return { kind: "recovery-required", head: previous, observed, reason: "no-common-ancestor" };
    }

    const indices = new Map(this.journal.map((header, index) => [header.hash, index]));
    const oldest = this.journal[0]!;
    const branch: BlockHeader[] = [];
    let cursor = observed;

    for (;;) {
      const index = indices.get(cursor.hash);
      if (index !== undefined) {
        const ancestor = this.journal[index]!;
        if (ancestor.number !== cursor.number || ancestor.parentHash !== cursor.parentHash) {
          throw new RpcError("Ancestor hash has inconsistent header fields", { method: "eth_getBlockByHash", knownKind: "behind-head" });
        }
        const added = branch.reverse();
        return this.commitBranch(observed, index, added, [...this.journal.slice(0, index + 1), ...added], exclude, confirmation);
      }
      if (cursor.number <= oldest.number) {
        await this.headerAt(observed.number, exclude, observed);
        return { kind: "recovery-required", head: previous, observed, reason: "no-common-ancestor" };
      }
      branch.push(cursor);
      cursor = await this.parentOf(cursor);
    }
  }
}
