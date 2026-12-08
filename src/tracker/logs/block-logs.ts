import { toEventSelector, type AbiEvent, type Hash, type Hex } from "viem";
import type { RpcPool } from "../providers/pool";
import { createGetLogsByBlockHash, type LogFilter } from "./get-logs";
import type { HeadTracker } from "./head-tracker";
import { prepareJournalPage } from "./journal-page";
import type { BlockHeader, LogPage } from "./types";

type Copy = { selectors: ReadonlySet<Hex>; logs: Promise<LogPage["logs"]> };
type CopyFilter = { events: ReadonlyMap<Hex, AbiEvent>; addresses?: ReadonlySet<string> };

/**
 * One read per journaled block for every reader that takes it by hash (D55): the block's logs of
 * every event any reader has asked for, by topic alone, kept while the head journal holds the block
 * and filtered on our side for each reader as its own request would. The state families read the
 * head, the tip the same block, and discovery the copy made when its pin was the head.
 */
export class BlockLogs {
  private readonly tracker: Pick<HeadTracker, "headers">;
  private readonly read: ReturnType<typeof createGetLogsByBlockHash>;
  /** every event asked for so far: a reader's first request after a start reads the block again with its events added */
  private readonly events = new Map<Hex, AbiEvent>();
  private readonly copies = new Map<Hash, Copy>();

  constructor(options: { pool: RpcPool; tracker: Pick<HeadTracker, "headers"> }) {
    this.tracker = options.tracker;
    this.read = createGetLogsByBlockHash(options.pool, (page, expected) => prepareJournalPage(page, expected, this.tracker.headers()));
  }

  async at(block: BlockHeader, filter: LogFilter): Promise<LogPage> {
    const wanted = copyFilter(filter);
    if (!wanted) return this.read(block, filter);
    for (const [selector, event] of wanted.events) this.events.set(selector, event);
    const kept = this.copies.get(block.hash);
    const copy = kept && [...wanted.events.keys()].every((selector) => kept.selectors.has(selector)) ? kept : this.fetch(block);
    const logs = (await copy.logs).filter((log) => wanted.events.has(log.topics[0]?.toLowerCase() as Hex) &&
      (!wanted.addresses || wanted.addresses.has(log.address.toLowerCase())));
    return { from: block.number, to: block.number, logs };
  }

  private fetch(block: BlockHeader): Copy {
    const journaled = new Set(this.tracker.headers().map(({ hash }) => hash));
    for (const hash of this.copies.keys()) if (!journaled.has(hash)) this.copies.delete(hash);
    const copy: Copy = {
      selectors: new Set(this.events.keys()),
      logs: this.read(block, { events: [...this.events.values()], strict: false }).then(({ logs }) => logs),
    };
    this.copies.set(block.hash, copy);
    // a failed read is not kept: the next request reads the block again
    copy.logs.catch(() => { if (this.copies.get(block.hash) === copy) this.copies.delete(block.hash); });
    return copy;
  }
}

/** What a copy needs to answer a filter as the node would; none for a filter it cannot (no event, indexed arguments, an empty address list). */
function copyFilter(filter: LogFilter): CopyFilter | undefined {
  const events = filter.events ?? (filter.event ? [filter.event] : []);
  if (events.length === 0 || filter.args !== undefined) return undefined;
  if (Array.isArray(filter.address) && filter.address.length === 0) return undefined;
  const addresses = filter.address === undefined ? undefined : new Set([filter.address].flat().map((entry) => entry.toLowerCase()));
  return { events: new Map(events.map((event) => [toEventSelector(event), event])), addresses };
}
