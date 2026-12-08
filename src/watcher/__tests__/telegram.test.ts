import { describe, expect, it } from "bun:test";
import { sendTelegram } from "../telegram";

const target = { token: "123:SECRET-token", chatId: "-100200" };
type Call = { url: string; init: RequestInit };

class FakeTelegram {
  readonly calls: Call[] = [];
  private readonly answer: () => Promise<Response>;

  constructor(answer: () => Promise<Response>) {
    this.answer = answer;
  }

  readonly fetch = ((url: string, init: RequestInit) => {
    this.calls.push({ url, init });
    return this.answer();
  }) as unknown as typeof fetch;
}

const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

describe("Telegram messages", () => {
  it("go as plain text to the bot's chat, and count as sent on ok", async () => {
    const telegram = new FakeTelegram(json(200, { ok: true, result: {} }));
    expect(await sendTelegram(target, "ALERT v4:0x00_ab: late", { timeoutMs: 1_000, fetch: telegram.fetch })).toEqual({ ok: true });
    const [{ url, init }] = telegram.calls as [Call];
    expect(url).toBe("https://api.telegram.org/bot123:SECRET-token/sendMessage");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ chat_id: "-100200", text: "ALERT v4:0x00_ab: late", disable_web_page_preview: true });
  });

  it("are cut to fit Telegram's limit", async () => {
    const telegram = new FakeTelegram(json(200, { ok: true }));
    await sendTelegram(target, "x".repeat(5_000), { timeoutMs: 1_000, fetch: telegram.fetch });
    expect(JSON.parse(telegram.calls[0]!.init.body as string).text).toHaveLength(4_000);
  });

  it("give the status and Telegram's description when refused", async () => {
    const telegram = new FakeTelegram(json(400, { ok: false, description: "Bad Request: chat not found" }));
    expect(await sendTelegram(target, "hi", { timeoutMs: 1_000, fetch: telegram.fetch }))
      .toEqual({ ok: false, reason: "HTTP 400: Bad Request: chat not found" });
  });

  it("are not sent when the answer is not Telegram's", async () => {
    const telegram = new FakeTelegram(async () => new Response("<html>bad gateway</html>", { status: 502 }));
    expect(await sendTelegram(target, "hi", { timeoutMs: 1_000, fetch: telegram.fetch })).toEqual({ ok: false, reason: "HTTP 502" });
  });

  it("never pass on a fetch error, whose message can hold the URL and its token", async () => {
    const telegram = new FakeTelegram(async () => { throw new Error("Unable to connect: https://api.telegram.org/bot123:SECRET-token/sendMessage"); });
    const outcome = await sendTelegram(target, "hi", { timeoutMs: 1_000, fetch: telegram.fetch });
    expect(outcome).toEqual({ ok: false, reason: "no answer" });
    expect(JSON.stringify(outcome)).not.toContain("SECRET");
  });

  it("give up on an answer that does not come in time", async () => {
    const telegram = new FakeTelegram(() => new Promise<Response>(() => {}));
    const began = performance.now();
    expect(await sendTelegram(target, "hi", { timeoutMs: 50, fetch: telegram.fetch })).toEqual({ ok: false, reason: "no answer" });
    expect(performance.now() - began).toBeLessThan(1_000);
  });
});
