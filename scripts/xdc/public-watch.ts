import { createPublicClient, formatTransaction, http, rpcSchema, type PublicClient, type RpcTransaction } from "viem";
import type { PullBot } from "./bot";
import { PUBLIC_RPCS, VALIDATOR_CONTRACTS, xdc } from "./constants";
import { pendingTxOf } from "./pending-tx";
import type { Config } from "./types";

const POLL_TIMEOUT_MS = 2_500;

type TxpoolByNonce = Record<string, RpcTransaction>;
type TxpoolSchema = [{
  Method: "txpool_content";
  Parameters?: undefined;
  ReturnType: { pending: Record<string, TxpoolByNonce>; queued: Record<string, TxpoolByNonce> };
}];

/** viem has txpool_content only as a test-client action, so the method is declared here and sent with `request`. */
function txpoolClient(url: string) {
  return createPublicClient({ chain: xdc, transport: http(url, { retryCount: 0, timeout: POLL_TIMEOUT_MS }), rpcSchema: rpcSchema<TxpoolSchema>() });
}

function priceClient(url: string): PublicClient {
  return createPublicClient({ chain: xdc, cacheTime: 0, transport: http(url, { batch: { wait: 0 }, retryCount: 0, timeout: POLL_TIMEOUT_MS }) });
}

/**
 * The same two questions as the paid socket (what is pending, where is the price), asked of XinFin's
 * free nodes on a timer. It sees a pending transaction about half a second later, and it is what
 * keeps the bot working while the paid socket is down.
 */
export class PublicNodeWatch {
  private readonly txpoolClients = PUBLIC_RPCS.map(txpoolClient);
  private readonly priceClients = PUBLIC_RPCS.map(priceClient);
  private txpoolReads = 0;
  private txpoolFailures = 0;

  constructor(private readonly config: Config, private readonly bot: PullBot) {}

  start(): void {
    if (this.config.txpoolPollMs > 0) void this.txpoolLoop();
    void this.priceLoop();
  }

  statusLine(): string {
    return `txpool polls: ${this.txpoolReads} (${this.txpoolFailures} failed)`;
  }

  private async txpoolLoop(): Promise<void> {
    for (let turn = 0; ; turn++) {
      await this.readTxpool(turn);
      await Bun.sleep(this.config.txpoolPollMs);
    }
  }

  private async readTxpool(turn: number): Promise<void> {
    const client = this.txpoolClients[turn % this.txpoolClients.length]!;
    this.txpoolReads++;
    let pendingBySender: Record<string, TxpoolByNonce>;
    try {
      pendingBySender = (await client.request({ method: "txpool_content" })).pending;
    } catch {
      this.txpoolFailures++;
      return;
    }
    for (const byNonce of Object.values(pendingBySender)) {
      for (const raw of Object.values(byNonce)) {
        if (raw.to && VALIDATOR_CONTRACTS.has(raw.to.toLowerCase())) continue;
        const pending = pendingTxOf(formatTransaction(raw));
        if (pending) this.bot.onPendingTransaction(pending, "txpool poll");
      }
    }
  }

  private async priceLoop(): Promise<void> {
    for (let turn = 0; ; turn++) {
      await this.bot.review(this.priceClients[turn % this.priceClients.length]!, "public poll");
      await Bun.sleep(this.config.pricePollMs);
    }
  }
}
