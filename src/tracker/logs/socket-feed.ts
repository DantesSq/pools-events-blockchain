import type { Hash } from "viem";
import type { HeadSocketEndpoint } from "@/chains/types";
import { errorText, HeadSocket, type HeadConnection } from "./head-socket";
import type { BlockHeader } from "./types";

const CHECK_EVERY_MS = 1_000;
/** A socket can go quiet without closing (sentio's did for 12 and 26 s on Base): after this it is opened again. */
const SILENCE_MS = 15_000;
const REOPEN_FIRST_MS = 5_000;
const REOPEN_MAX_MS = 60_000;

type Socket = {
  readonly url: string;
  readonly host: string;
  connection: HeadConnection | undefined;
  /** when it last pushed a head, or was opened */
  heardAt: number;
  reopenAt: number;
  reopenWaitMs: number;
  heads: number;
  losses: number;
  lastLoss: string | undefined;
};

export type PushedHeader = { header: BlockHeader; hosts: ReadonlySet<string> };

/**
 * The headers a chain's sockets push, by hash, with the operators (hosts) that pushed each (D68).
 * A socket that closes, fails or goes quiet is opened again; with none up the feed only runs dry,
 * and the headers it lacks are asked for over HTTP.
 */
export class SocketFeed {
  private readonly sockets: Socket[];
  private readonly keepBlocks: bigint;
  private readonly connect: (url: string) => HeadConnection;
  private readonly now: () => number;
  private readonly log: Pick<Console, "warn">;
  private readonly headers = new Map<Hash, { header: BlockHeader; hosts: Set<string> }>();
  private last: { number: bigint; at: number } | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: {
    sockets: readonly HeadSocketEndpoint[];
    /** how far below the newest head a header is kept */
    keepBlocks: number;
    connect?: (url: string) => HeadConnection;
    now?: () => number;
    log?: Pick<Console, "warn">;
  }) {
    const { sockets, keepBlocks, connect = (url) => new HeadSocket(url), now = Date.now, log = console } = options;
    this.sockets = sockets.map(({ url }) => ({ url, host: new URL(url).host, connection: undefined, heardAt: 0,
      reopenAt: Number.NEGATIVE_INFINITY, reopenWaitMs: REOPEN_FIRST_MS, heads: 0, losses: 0, lastLoss: undefined }));
    this.keepBlocks = BigInt(keepBlocks);
    this.connect = connect;
    this.now = now;
    this.log = log;
  }

  start(): void {
    this.check();
    this.timer = setInterval(() => this.check(), CHECK_EVERY_MS);
    this.timer.unref();
  }

  /** Drops the sockets that went quiet and opens those that are due. */
  check(): void {
    const now = this.now();
    for (const socket of this.sockets) {
      if (socket.connection && now - socket.heardAt >= SILENCE_MS) this.lose(socket, socket.connection, `no head for ${SILENCE_MS} ms`);
      else if (!socket.connection && now >= socket.reopenAt) this.open(socket);
    }
  }

  header(hash: Hash): PushedHeader | undefined {
    return this.headers.get(hash);
  }

  /** The head pushed last, by any socket, and when. */
  newest(): { number: bigint; at: number } | undefined {
    return this.last;
  }

  status() {
    return this.sockets.map(({ url, connection, heads, losses, lastLoss }) => ({ url, open: connection !== undefined, heads, losses, lastLoss }));
  }

  close(): void {
    clearInterval(this.timer);
    for (const socket of this.sockets) {
      const { connection } = socket;
      socket.connection = undefined;
      socket.reopenAt = Number.POSITIVE_INFINITY;
      connection?.close();
    }
  }

  private open(socket: Socket): void {
    const connection = this.connect(socket.url);
    socket.connection = connection;
    socket.heardAt = this.now();
    connection.open({
      onHead: (header) => this.receive(socket, connection, header),
      onLost: (reason) => this.lose(socket, connection, reason),
    }).catch((error: unknown) => this.lose(socket, connection, errorText(error)));
  }

  /** A connection already given up may still push or fail: only the socket's current one counts. */
  private receive(socket: Socket, connection: HeadConnection, header: BlockHeader): void {
    if (socket.connection !== connection) return;
    const at = this.now();
    socket.heardAt = at;
    socket.reopenWaitMs = REOPEN_FIRST_MS;
    socket.heads++;
    this.last = { number: header.number, at };
    const known = this.headers.get(header.hash);
    if (!known) this.headers.set(header.hash, { header, hosts: new Set([socket.host]) });
    else if (known.header.number === header.number && known.header.parentHash === header.parentHash) known.hosts.add(socket.host);
    for (const [hash, { header: { number } }] of this.headers) if (number < header.number - this.keepBlocks) this.headers.delete(hash);
  }

  private lose(socket: Socket, connection: HeadConnection, reason: string): void {
    if (socket.connection !== connection) return;
    socket.connection = undefined;
    socket.losses++;
    socket.lastLoss = reason;
    socket.reopenAt = this.now() + socket.reopenWaitMs;
    this.log.warn(`[heads] ${socket.host}: ${reason.split("\n")[0]}; opening it again in ${socket.reopenWaitMs} ms`);
    socket.reopenWaitMs = Math.min(socket.reopenWaitMs * 2, REOPEN_MAX_MS);
    connection.close();
  }
}
