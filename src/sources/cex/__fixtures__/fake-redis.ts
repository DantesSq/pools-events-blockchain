import type { Socket, TCPSocketListener } from "bun";
import type { CexChainRow } from "../parse";

type Connection = { buffered: string };

/**
 * A Redis that answers the few commands the readers of the cex Redis send, over a loopback socket, so the tests run
 * Bun's real client. `silent` accepts connections and never answers; `refuseReads` answers an error
 * to everything after the handshake.
 */
export class FakeRedis {
  readonly commands: string[][] = [];
  open = 0;
  private readonly listener: TCPSocketListener<Connection>;

  constructor(private readonly rows: readonly CexChainRow[], private readonly mode: "answers" | "silent" | "refuseReads" = "answers") {
    this.listener = Bun.listen<Connection>({
      hostname: "127.0.0.1", port: 0,
      socket: {
        open: (socket) => { socket.data = { buffered: "" }; this.open++; },
        close: () => { this.open--; },
        data: (socket, chunk) => this.receive(socket, chunk.toString()),
      },
    });
  }

  get url(): string {
    return `redis://127.0.0.1:${this.listener.port}`;
  }

  stop() {
    this.listener.stop(true);
  }

  private receive(socket: Socket<Connection>, text: string) {
    if (this.mode === "silent") return;
    socket.data.buffered += text;
    for (let next = takeCommand(socket.data.buffered); next; next = takeCommand(socket.data.buffered)) {
      socket.data.buffered = next.rest;
      this.commands.push(next.command);
      socket.write(this.answer(next.command));
    }
  }

  private answer([name = "", ...args]: string[]): string {
    const command = name.toUpperCase();
    if (command === "HELLO") return "%1\r\n$5\r\nproto\r\n:3\r\n";
    if (this.mode === "refuseReads") return "-LOADING Redis is loading the dataset in memory\r\n";
    if (command === "SCAN") return this.scan(Number(args[0]), args[2] ?? "*");
    if (command === "MGET") return array(args.map((key) => bulk(this.valueOf(key))));
    if (command === "GET") return bulk(this.valueOf(args[0]!));
    return `-ERR unexpected command ${command}\r\n`;
  }

  private valueOf(key: string): string | null {
    return this.rows.find((row) => row.key === key)?.value ?? null;
  }

  /** Two keys a page, the last key of a page repeated at the start of the next, as a real SCAN may. */
  private scan(cursor: number, pattern: string): string {
    const prefix = pattern.slice(0, pattern.indexOf("*"));
    const rows = this.rows.filter(({ key }) => key.startsWith(prefix));
    const page = rows.slice(Math.max(0, cursor - 1), cursor + 2).map(({ key }) => bulk(key));
    const next = cursor + 2 < rows.length ? cursor + 2 : 0;
    return array([bulk(String(next)), array(page)]);
  }
}

/** The first whole command of a RESP request, and what follows it; null while it is incomplete. */
function takeCommand(buffered: string): { command: string[]; rest: string } | null {
  const head = /^\*(\d+)\r\n/.exec(buffered);
  if (!head) return null;
  const command: string[] = [];
  let at = head[0].length;
  for (let i = 0; i < Number(head[1]); i++) {
    const size = /^\$(\d+)\r\n/.exec(buffered.slice(at));
    if (!size) return null;
    const from = at + size[0].length;
    const to = from + Number(size[1]);
    if (buffered.length < to + 2) return null;
    command.push(buffered.slice(from, to));
    at = to + 2;
  }
  return { command, rest: buffered.slice(at) };
}

function bulk(value: string | null): string {
  return value === null ? "_\r\n" : `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
}

function array(items: string[]): string {
  return `*${items.length}\r\n${items.join("")}`;
}
