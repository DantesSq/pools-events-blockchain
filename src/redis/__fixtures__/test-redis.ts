import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedisClient, type Subprocess } from "bun";
import { CHANGES_FIELD, changesKey, parseChange, poolKey, poolMatch, type WireChange } from "../contract";

/** null where there is no Redis to run (the VPS keeps its own in Docker): the tests are skipped there */
export const REDIS_SERVER = Bun.which("redis-server");

/** A real Redis on a free loopback port, in a folder of its own, gone when stopped. */
export class TestRedis {
  readonly port = freePort();
  readonly url = `redis://127.0.0.1:${this.port}`;
  private readonly directory = mkdtempSync(join(tmpdir(), "dex-redis-"));
  private process: Subprocess | undefined;

  async start(): Promise<void> {
    this.process = Bun.spawn([REDIS_SERVER!, "--port", String(this.port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no", "--dir", this.directory],
      { stdout: "ignore", stderr: "ignore" });
    for (let attempt = 0; attempt < 100; attempt++) {
      try { await this.ask("PING"); return; }
      catch { await Bun.sleep(20); }
    }
    throw new Error("redis-server did not start");
  }

  /** as a crash: what it held is lost */
  async kill(): Promise<void> {
    this.process?.kill("SIGKILL");
    await this.process?.exited;
    this.process = undefined;
  }

  /** Stops answering, with its connections left open. Bun's `Subprocess.kill` does not send SIGSTOP. */
  async pause(): Promise<void> {
    process.kill(this.process!.pid, "SIGSTOP");
    await Bun.sleep(100);
  }

  resume() { process.kill(this.process!.pid, "SIGCONT"); }

  async stop(): Promise<void> {
    await this.kill();
    rmSync(this.directory, { recursive: true, force: true });
  }

  async ask(name: string, ...args: string[]): Promise<unknown> {
    const client = new RedisClient(this.url, { connectionTimeout: 1_000, autoReconnect: false, maxRetries: 0, enableOfflineQueue: false });
    try {
      await client.connect();
      return await client.send(name, args);
    } finally { client.close(); }
  }

  /** The commands `work` made Redis run, in order, each with its first argument. */
  async commandsDuring(work: () => Promise<unknown>): Promise<string[]> {
    let seen = "";
    const socket = await Bun.connect({ hostname: "127.0.0.1", port: this.port, socket: { data: (_socket, chunk) => { seen += chunk.toString(); } } });
    try {
      socket.write("MONITOR\r\n");
      while (!seen.includes("+OK")) await Bun.sleep(5);
      await work();
      await this.ask("ECHO", "end of work");
      while (!seen.includes('"end of work"')) await Bun.sleep(5);
    } finally { socket.end(); }
    return [...seen.matchAll(/^\+[\d.]+ \[[^\]]*\] "([^"]*)"(?: "([^"]*)")?/gm)].map(([, name, argument]) => argument === undefined ? name! : `${name} ${argument}`);
  }

  async get(key: string): Promise<string | null> {
    return await this.ask("GET", key) as string | null;
  }

  async keys(pattern: string): Promise<string[]> {
    return (await this.ask("KEYS", pattern) as string[]).sort();
  }

  /** ids of the pool records of a stream */
  async pools(chain: string, stream: string): Promise<string[]> {
    const prefix = poolKey(chain, stream, "");
    return (await this.keys(poolMatch(chain))).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
  }

  async changes(chain: string): Promise<WireChange[]> {
    const entries = await this.ask("XRANGE", changesKey(chain), "-", "+") as [string, string[]][];
    return entries.map(([, fields]) => parseChange(fields[fields.indexOf(CHANGES_FIELD) + 1]!)!);
  }
}

function freePort(): number {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = listener;
  listener.stop(true);
  return port;
}
