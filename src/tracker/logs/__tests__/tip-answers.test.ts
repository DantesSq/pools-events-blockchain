import { describe, expect, it } from "bun:test";
import { parseAbiItem, toEventSelector, type AbiEvent, type Address, type Hash } from "viem";
import { ETHEREUM } from "@/chains/ethereum";
import { UNIV2_SYNC_EVENT } from "@/pools/v2/protocols/univ2-abi";
import { address, hash } from "../../discovery/__tests__/creation-fixtures";
import type { RpcPool } from "../../providers/pool";
import { BlockLogs } from "../block-logs";
import { JournalLogSource } from "../journal-source";
import { TipAnswers, type TipAnswer } from "../tip-answers";
import type { BlockHeader, LogPage } from "../types";

const OTHER = parseAbiItem("event Other(uint256 value)");
const SYNC = toEventSelector(UNIV2_SYNC_EVENT);

function chain(from: number, to: number, label = "a", parent = hash("before")): BlockHeader[] {
  const headers: BlockHeader[] = [];
  for (let number = from; number <= to; number++) {
    headers.push({ number: BigInt(number), hash: hash(`${label}:${number}`), parentHash: headers.at(-1)?.hash ?? parent });
  }
  return headers;
}

function log(block: BlockHeader, logIndex: number, event: AbiEvent = UNIV2_SYNC_EVENT, emitter: Address = address(1)): LogPage["logs"][number] {
  return { address: emitter, topics: [toEventSelector(event)], data: "0x", blockNumber: block.number, blockHash: block.hash,
    transactionHash: hash(`tx:${block.hash}:${logIndex}`), transactionIndex: logIndex, logIndex, removed: false };
}

/** An answer for `headers`, its last block the head; only the blocks in `logs` had one. */
function answer(headers: BlockHeader[], logs: LogPage["logs"], events: AbiEvent[] = [UNIV2_SYNC_EVENT, OTHER]): TipAnswer {
  const blocks = new Map<bigint, { hash: Hash; logs: LogPage["logs"] }>();
  for (const entry of logs) {
    const block = blocks.get(entry.blockNumber) ?? { hash: entry.blockHash, logs: [] };
    block.logs.push(entry);
    blocks.set(entry.blockNumber, block);
  }
  return { from: headers[0]!.number, to: headers.at(-1)!.number, head: headers.at(-1)!.hash, selectors: new Set(events.map((event) => toEventSelector(event))), blocks };
}

const hashesOf = (headers: BlockHeader[]) => new Set(headers.map((header) => header.hash));

describe("the logs of kept range reads", () => {
  const headers = chain(10, 14);
  const [b10, b11, b12, , b14] = headers as [BlockHeader, BlockHeader, BlockHeader, BlockHeader, BlockHeader];

  it("gives a block's logs, and an empty list for a block that had none", () => {
    const answers = new TipAnswers();
    const [first, last] = [log(b10, 0), log(b14, 0)];
    answers.keep(answer(headers, [first, last]), []);
    expect(answers.logsAt(b10, hashesOf(headers), [SYNC])).toEqual([first]);
    expect(answers.logsAt(b12, hashesOf(headers), [SYNC])).toEqual([]);
    expect(answers.logsAt(b14, hashesOf(headers), [SYNC])).toEqual([last]);
  });

  it("says nothing about a block outside its range or an event it did not ask for", () => {
    const answers = new TipAnswers();
    answers.keep(answer(headers.slice(1), [log(b14, 0)], [UNIV2_SYNC_EVENT]), []);
    expect(answers.logsAt(b10, hashesOf(headers), [SYNC])).toBeUndefined();
    expect(answers.logsAt(b11, hashesOf(headers), [SYNC, toEventSelector(OTHER)])).toBeUndefined();
  });

  it("is unusable before its head is journaled and after a reorg takes it away", () => {
    const answers = new TipAnswers();
    answers.keep(answer(headers, [log(b10, 0), log(b14, 0)]), []);
    expect(answers.logsAt(b10, hashesOf(headers.slice(0, 4)), [SYNC])).toBeUndefined();
    // b12 is still on the chain, but nothing says the blocks read above it led to this fork
    const fork = [...headers.slice(0, 3), ...chain(13, 14, "fork", b12.hash)];
    expect(answers.logsAt(b12, hashesOf(fork), [SYNC])).toBeUndefined();
  });

  it("takes another answer when the first one has the block with another hash", () => {
    const answers = new TipAnswers();
    const journal = headers.slice();
    const wrong = log({ ...b11, hash: hash("mixed:11") }, 0);
    answers.keep(answer(headers.slice(0, 4), [wrong, log(headers[3]!, 0)]), []);
    expect(answers.logsAt(b11, hashesOf(journal), [SYNC])).toBeUndefined();
    const right = log(b11, 0);
    answers.keep(answer(headers, [right, log(b14, 0)]), journal);
    expect(answers.logsAt(b11, hashesOf(journal), [SYNC])).toEqual([right]);
  });

  it("lets an answer go once the journal has moved past its head", () => {
    const answers = new TipAnswers();
    answers.keep(answer(headers, [log(b14, 0)]), []);
    const later = chain(15, 20, "a", b14.hash);
    answers.keep(answer(later, [log(later.at(-1)!, 0)]), later);
    expect(answers.logsAt(b10, hashesOf([...headers, ...later]), [SYNC])).toBeUndefined();
  });
});

describe("held blocks as one page", () => {
  const headers = chain(10, 14);
  const [b10, , b12, b13, b14] = headers as [BlockHeader, BlockHeader, BlockHeader, BlockHeader, BlockHeader];

  function setup(journal: BlockHeader[] = headers) {
    const reads: { blockHash?: Hash }[] = [];
    const state = { journal };
    const pool: RpcPool = {
      use: async (_selector, work) => work({ getLogs: async (query: { blockHash?: Hash }) => { reads.push(query); return []; } } as never, {} as never),
      stats: () => [],
    };
    const answers = new TipAnswers();
    const tracker = { headers: () => state.journal };
    const blockLogs = new BlockLogs({ pool, tracker, answers });
    const source = (maxBlocksByHash?: number) => new JournalLogSource({ pool, config: ETHEREUM, tracker, blockLogs, maxBlocksByHash });
    return { answers, blockLogs, source, reads, state, pool, tracker };
  }
  const sync = { streamId: "state:v2", shape: "dense-topic" as const, event: UNIV2_SYNC_EVENT };

  it("serves every held block at once, filtered as the reader's own request, without a request", async () => {
    const t = setup();
    const mine = [log(b10, 0), log(b12, 1), log(b14, 2)];
    t.answers.keep(answer(headers, [mine[0]!, log(b12, 0, OTHER), mine[1]!, mine[2]!, log(b14, 3, OTHER)]), []);
    expect(await t.source().page({ ...sync, fromBlock: 10n, toBlock: 14n })).toEqual({ from: 10n, to: 14n, logs: mine, blockHash: b14.hash });
    const onlyOther = await t.source().page({ streamId: "other", shape: "address", address: address(2), events: [OTHER], fromBlock: 11n, toBlock: 13n });
    expect(onlyOther).toEqual({ from: 11n, to: 13n, logs: [], blockHash: b13.hash });
    expect(t.reads).toEqual([]);
  });

  it("serves a reader further behind than its by-hash limit too", async () => {
    const t = setup();
    t.answers.keep(answer(headers, [log(b14, 0)]), []);
    expect(await t.source(2).page({ ...sync, fromBlock: 10n, toBlock: 14n })).toMatchObject({ from: 10n, to: 14n, blockHash: b14.hash });
    expect(t.reads).toEqual([]);
  });

  it("stops at the first block no answer holds, which is then read by its hash", async () => {
    const t = setup();
    t.answers.keep(answer(headers.slice(0, 3), [log(b12, 0)]), []);
    expect(await t.source().page({ ...sync, fromBlock: 10n, toBlock: 14n })).toMatchObject({ from: 10n, to: 12n, blockHash: b12.hash });
    expect(await t.source().page({ ...sync, fromBlock: 13n, toBlock: 14n })).toMatchObject({ from: 13n, to: 13n, blockHash: b13.hash });
    expect(t.reads.map(({ blockHash }) => blockHash)).toEqual([b13.hash]);
  });

  it("joins neighbouring answers into one page", async () => {
    const t = setup();
    const logs = [log(b10, 0), log(b12, 0), log(b14, 0)];
    t.answers.keep(answer(headers.slice(0, 3), logs.slice(0, 2)), headers);
    t.answers.keep(answer(headers.slice(2), logs.slice(1)), headers);
    expect(await t.source().page({ ...sync, fromBlock: 10n, toBlock: 14n })).toEqual({ from: 10n, to: 14n, logs, blockHash: b14.hash });
  });

  it("reads the new fork's blocks itself after a reorg", async () => {
    const t = setup();
    t.answers.keep(answer(headers, [log(b14, 0)]), []);
    const fork = [...headers.slice(0, 4), ...chain(14, 14, "fork", b13.hash)];
    t.state.journal = fork;
    expect(await t.source().page({ ...sync, fromBlock: 14n, toBlock: 14n })).toMatchObject({ blockHash: fork[4]!.hash });
    expect(t.reads.map(({ blockHash }) => blockHash)).toEqual([fork[4]!.hash]);
  });

  it("never joins blocks on a chain that keeps no answers", async () => {
    const t = setup();
    const source = new JournalLogSource({ pool: t.pool, config: ETHEREUM, tracker: t.tracker, blockLogs: new BlockLogs({ pool: t.pool, tracker: t.tracker }) });
    expect(await source.page({ ...sync, fromBlock: 10n, toBlock: 14n })).toMatchObject({ from: 10n, to: 10n, blockHash: b10.hash });
    expect(t.reads).toHaveLength(1);
  });
});
