import { withinTime } from "@/redis/within-time";

const API = "https://api.telegram.org";
/** Telegram refuses a text over 4096 characters */
const MAX_TEXT = 4_000;
const MAX_REASON = 200;

export type TelegramTarget = { token: string; chatId: string };
export type SendOutcome = { ok: true } | { ok: false; reason: string };

/**
 * Sends plain text: without `parse_mode`, a `_` or `:` in a stream name cannot get the message
 * refused. A message counts as sent only once Telegram answers `ok`. The URL holds the token, so a
 * failure's reason is the HTTP status and Telegram's description, never a fetch error's message.
 */
export async function sendTelegram(target: TelegramTarget, text: string, options: { timeoutMs: number; fetch?: typeof fetch }): Promise<SendOutcome> {
  const post = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await withinTime(post(`${API}/bot${target.token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: target.chatId, text: text.slice(0, MAX_TEXT), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(options.timeoutMs),
    }), options.timeoutMs, "Telegram");
  } catch {
    return { ok: false, reason: "no answer" };
  }
  const body = await withinTime(response.json(), options.timeoutMs, "Telegram").catch(() => undefined) as { ok?: unknown; description?: unknown } | undefined;
  if (response.ok && body?.ok === true) return { ok: true };
  const description = typeof body?.description === "string" ? `: ${body.description.slice(0, MAX_REASON)}` : "";
  return { ok: false, reason: `HTTP ${response.status}${description}` };
}
