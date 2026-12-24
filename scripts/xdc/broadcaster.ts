import { createPublicClient, http, webSocket, type Hex, type PublicClient } from "viem";
import { PUBLIC_RPCS, xdc } from "./constants";
import type { Config } from "./types";

interface Route {
  name: string;
  client: PublicClient;
}

const SEND_TIMEOUT_MS = 4_000;
/** viem shares one socket per (url, keepAlive, reconnect); this interval differs from the feed's, so sends get a socket of their own. */
const SEND_SOCKET_KEEPALIVE_MS = 29_000;

function httpRoute(name: string, url: string): Route {
  return { name, client: createPublicClient({ chain: xdc, transport: http(url, { retryCount: 0, timeout: SEND_TIMEOUT_MS }) }) };
}

/** Sends one signed transaction down every route at once: the paid socket, the paid HTTPS endpoint and XinFin's public nodes. */
export class Broadcaster {
  private readonly routes: Route[];

  constructor(config: Config) {
    const socket = createPublicClient({
      chain: xdc,
      transport: webSocket(config.wssUrl, { keepAlive: { interval: SEND_SOCKET_KEEPALIVE_MS }, retryCount: 0, timeout: SEND_TIMEOUT_MS }),
    });
    this.routes = [{ name: "paid socket", client: socket }, httpRoute("paid https", config.rpcUrl)];
    if (!config.broadcastPaidOnly) {
      for (const url of [...PUBLIC_RPCS, ...config.extraBroadcastRpcs]) this.routes.push(httpRoute(new URL(url).host, url));
    }
  }

  /** Opens every connection ahead of the first send. Returns the routes that did not answer. */
  async warmUp(): Promise<string[]> {
    const answers = await Promise.allSettled(this.routes.map((route) => route.client.getChainId()));
    return this.routes.filter((_, index) => answers[index]!.status === "rejected").map((route) => route.name);
  }

  /** Resolves with the first route that accepted it; rejects with an AggregateError when none did. */
  send(serializedTransaction: Hex): Promise<string> {
    return Promise.any(this.routes.map((route) => this.sendVia(route, serializedTransaction)));
  }

  private async sendVia(route: Route, serializedTransaction: Hex): Promise<string> {
    await route.client.sendRawTransaction({ serializedTransaction });
    return route.name;
  }
}
