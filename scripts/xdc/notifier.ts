import { sendTelegram } from "@/watcher/telegram";
import type { Config } from "./types";

const TIMEOUT_MS = 10_000;
/** Pushover repeats an emergency message at this pace until it is acknowledged or expires. */
const PUSHOVER_RETRY_SECONDS = 30;
const PUSHOVER_EXPIRE_SECONDS = 300;

/** Console first, then Telegram and Pushover in the background: `send` never waits, so it is safe next to a pull. */
export class Notifier {
  constructor(private readonly config: Config) {}

  send(title: string, body: string, urgent = false): void {
    console.log(`\n[${new Date().toISOString().slice(11, 23)}] ${title}\n${body}`);
    if (this.config.telegram) void this.toTelegram(`${title}\n${body}`);
    if (this.config.pushover) void this.toPushover(title, body, urgent);
  }

  private async toTelegram(text: string): Promise<void> {
    const outcome = await sendTelegram(this.config.telegram!, text, { timeoutMs: TIMEOUT_MS });
    if (!outcome.ok) console.warn(`Telegram refused a message: ${outcome.reason}`);
  }

  private async toPushover(title: string, message: string, urgent: boolean): Promise<void> {
    try {
      const response = await fetch("https://api.pushover.net/1/messages.json", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: this.config.pushover!.token,
          user: this.config.pushover!.user,
          title: title.slice(0, 250),
          message: message.slice(0, 1024),
          priority: urgent ? 2 : 0,
          ...(urgent ? { retry: PUSHOVER_RETRY_SECONDS, expire: PUSHOVER_EXPIRE_SECONDS, sound: "siren" } : {}),
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) console.warn(`Pushover refused a message: HTTP ${response.status}`);
    } catch {
      console.warn("Pushover did not answer");
    }
  }
}
