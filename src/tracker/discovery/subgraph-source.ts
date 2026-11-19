import type { GraphqlClient } from "./graphql";
import type { DiscoveryTarget, SubgraphFlavour } from "./flavours";
import type { BlockRef, DiscoveryPage, IdOrderedSource } from "./types";

/**
 * Subgraph discovery — the ACCELERATOR. Everything it yields, a factory log crawl could have
 * yielded; it exists because 400k pairs arrive in minutes instead of hours.
 *
 * HYGIENE, all of it enforced here and none of it optional:
 *  - `_meta` is read FIRST. `hasIndexingErrors` or a lag beyond `maxLagBlocks` → `pin()` throws
 *    `SubgraphUnhealthyError` and the caller falls back to on-chain discovery. A subgraph that
 *    skipped a handler has silently lost pools; there is no way to detect which.
 *  - the schema is INTROSPECTED before the first page, and a missing field aborts the run.
 *  - EVERY page is pinned to the same block N (`block: { number: N }`), so pages read minutes
 *    apart still describe one consistent state.
 *  - pagination is `id_gt`, never `skip` — `skip` degrades quadratically and caps out.
 *
 * N sits `confirmations` behind the chain head, and its hash comes from the CHAIN, not from the
 * subgraph: nothing discovered can be reorged out, and the pin can be checked against an RPC.
 */

export class SubgraphUnhealthyError extends Error {}

export interface SubgraphSourceOptions {
  client: GraphqlClient;
  flavour: SubgraphFlavour;
  target: DiscoveryTarget;
  /** `ChainConfig.discoveryConfirmations` */
  confirmations: number;
  /** how far behind the chain head the subgraph may be before it is refused */
  maxLagBlocks: number;
  getHead(): Promise<bigint>;
  getBlockHash(block: bigint): Promise<`0x${string}`>;
  /** The Graph caps `first` at 1000 */
  pageSize?: number;
  log?: Pick<Console, "warn">;
}

interface Meta {
  _meta: { block: { number: number }; hasIndexingErrors: boolean } | null;
}
interface TypeInfo {
  __type: { fields: { name: string }[] | null } | null;
}

export class SubgraphDiscoverySource implements IdOrderedSource {
  readonly id = "subgraph";
  private readonly options: SubgraphSourceOptions;
  private readonly pageSize: number;
  private readonly log: Pick<Console, "warn">;
  private readonly name: string;

  constructor(options: SubgraphSourceOptions) {
    this.options = options;
    this.pageSize = options.pageSize ?? 1000;
    this.log = options.log ?? console;
    this.name = `${options.target.family}:${options.target.protocol} subgraph`;
  }

  async pin(): Promise<BlockRef> {
    const { client, confirmations, maxLagBlocks } = this.options;
    const { _meta } = await client.query<Meta>(
      "query Meta { _meta { block { number } hasIndexingErrors } }"
    );
    if (!_meta) throw new SubgraphUnhealthyError(`${this.name}: no _meta`);
    if (_meta.hasIndexingErrors) {
      throw new SubgraphUnhealthyError(`${this.name}: hasIndexingErrors — data may be silently incomplete`);
    }

    const indexed = BigInt(_meta.block.number);
    const head = await this.options.getHead();
    if (head - indexed > BigInt(maxLagBlocks)) {
      throw new SubgraphUnhealthyError(
        `${this.name}: ${head - indexed} blocks behind head (limit ${maxLagBlocks})`
      );
    }
    await this.assertSchema();

    // never ahead of what EITHER side has seen, then back off by the confirmation depth
    const number = (indexed < head ? indexed : head) - BigInt(confirmations);
    return { number, hash: await this.options.getBlockHash(number) };
  }

  async page({ from, pin, after }: { from: bigint; pin: BlockRef; after?: string }): Promise<(DiscoveryPage & { last: boolean }) | undefined> {
    const { client, flavour, target } = this.options;
    // A String-typed block field makes `_gte` a LEXICAL comparison ("9999999" > "10000000").
    // That is only equivalent to the numeric one while every block in range has the same
    // number of digits — so refuse, loudly, the day that stops being true on some chain.
    if (flavour.createdBlockType === "String" && from.toString().length !== pin.number.toString().length) {
      throw new SubgraphUnhealthyError(
        `${this.name}: ${flavour.createdBlockField} is a String and the range ${from}..${pin.number} ` +
          `crosses a digit boundary — a lexical filter would silently drop pools`
      );
    }

    // the exact text, whitespace included, is what recorded sessions replay against
    const query = `query Page($first: Int!, $after: ID!, $from: ${flavour.createdBlockType}!, $block: Int!) {
        rows: ${flavour.collection}(
          first: $first, orderBy: id, orderDirection: asc,
          where: { id_gt: $after, ${flavour.createdBlockField}_gte: $from },
          block: { number: $block }
        ) { ${flavour.selection} }
      }`;

    const { rows } = await client.query<{ rows: { id: string }[] }>(query, {
      first: this.pageSize,
      after: after ?? "",
      from: from.toString(),
      block: Number(pin.number),
    });
    if (rows.length === 0) return undefined;

    const records = [];
    let rejected = 0;
    for (const row of rows) {
      const record = flavour.toRecord(row, target);
      if (record) records.push(record);
      else {
        rejected++;
        this.log.warn(`[discovery] ${this.name}: REJECTED row ${JSON.stringify(row).slice(0, 300)}`);
      }
    }
    // a short page is the end: no extra query just to receive an empty one
    return { records, rejected, cursor: rows.at(-1)!.id, last: rows.length < this.pageSize };
  }

  private async assertSchema(): Promise<void> {
    const { client, flavour } = this.options;
    const info = await client.query<TypeInfo>(
      `query Schema { __type(name: "${flavour.typeName}") { fields { name } } }`
    );
    const present = new Set(info.__type?.fields?.map((field) => field.name) ?? []);
    const missing = flavour.requiredFields.filter((field) => !present.has(field));
    if (missing.length > 0) {
      throw new SubgraphUnhealthyError(
        `${this.name}: type ${flavour.typeName} lacks ${missing.join(", ")} — schema flavour mismatch`
      );
    }
  }
}
